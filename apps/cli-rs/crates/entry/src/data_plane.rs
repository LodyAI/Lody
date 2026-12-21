use crate::machine_monitor_plane::{MachineMonitorBroadcastFn, MachineMonitorPlane};
#[cfg(unix)]
use crate::socket_paths::{
    MAX_UNIX_SOCKET_PATH_BYTES, path_byte_len, resolve_private_short_socket_dir,
};
use lody_app::{
    ClockPort, DataPlaneDelta, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort,
    IdGeneratorPort, LocalMachineRegistration, MachineMonitorSampler, PortError, PortErrorKind,
    PortResult, RemoteCatalogBootstrap, RoomObserverGeneration, SequentialIdGenerator,
    VirtualClock, WorkspaceId,
};
use lody_telemetry::{ParityTraceEvent, ResultObserveExt as _, data_plane_span, emit_parity_event};
use parking_lot::Mutex;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;
use tokio_util::task::TaskTracker;

pub const LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION: u64 = 7;
pub const LOCAL_LORO_DATA_PLANE_MAX_FRAME_BYTES: usize = 32 * 1024 * 1024;
pub const LOCAL_LORO_DATA_PLANE_MAX_PAYLOAD_BYTES: usize =
    LOCAL_LORO_DATA_PLANE_MAX_FRAME_BYTES - 64 * 1024;
pub const LOCAL_LORO_DATA_PLANE_MAX_ASSEMBLED_BYTES: usize = 128 * 1024 * 1024;
pub const LOCAL_LORO_DATA_PLANE_MAX_CHUNK_COUNT: usize = 256;
pub const LOCAL_LORO_DATA_PLANE_MAX_CHUNK_ASSEMBLIES_PER_CONN: usize = 64;
pub const LOCAL_LORO_DATA_PLANE_MAX_QUEUED_FRAMES: usize = 256;
pub const LOCAL_LORO_DATA_PLANE_MAX_QUEUED_BYTES: usize = 64 * 1024 * 1024;
pub const LOCAL_LORO_DATA_PLANE_MAX_EPHEMERAL_FRAMES: usize = 64;
pub const LOCAL_LORO_DATA_PLANE_MAX_EPHEMERAL_BYTES: usize = 4 * 1024 * 1024;
pub const LOCAL_LORO_DATA_PLANE_PAYLOAD_TOO_LARGE: &str = "payload_too_large";
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const HANDSHAKE_MAX_BYTES: usize = 1024;
const IDLE_TIMEOUT: Duration = Duration::from_secs(60);
const PRESENCE_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(15);

#[derive(Clone, Copy, Debug)]
pub(crate) struct DataPlaneLimits {
    pub(crate) max_frame_bytes: usize,
    pub(crate) max_payload_bytes: usize,
    pub(crate) max_assembled_bytes: usize,
    pub(crate) max_chunk_count: usize,
    pub(crate) max_chunk_assemblies_per_conn: usize,
    pub(crate) max_queued_frames: usize,
    pub(crate) max_queued_bytes: usize,
    pub(crate) max_ephemeral_frames: usize,
    pub(crate) max_ephemeral_bytes: usize,
}

impl Default for DataPlaneLimits {
    fn default() -> Self {
        Self {
            max_frame_bytes: LOCAL_LORO_DATA_PLANE_MAX_FRAME_BYTES,
            max_payload_bytes: LOCAL_LORO_DATA_PLANE_MAX_PAYLOAD_BYTES,
            max_assembled_bytes: LOCAL_LORO_DATA_PLANE_MAX_ASSEMBLED_BYTES,
            max_chunk_count: LOCAL_LORO_DATA_PLANE_MAX_CHUNK_COUNT,
            max_chunk_assemblies_per_conn: LOCAL_LORO_DATA_PLANE_MAX_CHUNK_ASSEMBLIES_PER_CONN,
            max_queued_frames: LOCAL_LORO_DATA_PLANE_MAX_QUEUED_FRAMES,
            max_queued_bytes: LOCAL_LORO_DATA_PLANE_MAX_QUEUED_BYTES,
            max_ephemeral_frames: LOCAL_LORO_DATA_PLANE_MAX_EPHEMERAL_FRAMES,
            max_ephemeral_bytes: LOCAL_LORO_DATA_PLANE_MAX_EPHEMERAL_BYTES,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum OutboundClass {
    /// Critical control frames (`pong`, `error`, terminal `room-status`).
    Control,
    /// Ordered room catch-up and incremental sync frames (`joined`, `update`, `room-status`).
    OrderedRoom,
    /// Periodic latest-wins ephemeral pushes (`presence`, `machine-monitor`).
    Ephemeral,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SendOutcome {
    Enqueued,
    FrameTooLarge,
    SlowConsumerDisconnected,
    AlreadyClosed,
}

impl SendOutcome {
    fn is_disconnected(self) -> bool {
        matches!(self, Self::SlowConsumerDisconnected | Self::AlreadyClosed)
    }
}

struct OutboundState {
    closed: bool,
    ordered: VecDeque<String>,
    ordered_bytes: usize,
    ephemeral: VecDeque<String>,
    ephemeral_bytes: usize,
}

#[derive(Clone)]
struct ConnectionSender {
    conn_id: u64,
    limits: DataPlaneLimits,
    state: Arc<Mutex<OutboundState>>,
    notify: Arc<Notify>,
    conn_cancel: CancellationToken,
}

impl ConnectionSender {
    fn new(conn_id: u64, limits: DataPlaneLimits, conn_cancel: CancellationToken) -> Self {
        Self {
            conn_id,
            limits,
            state: Arc::new(Mutex::new(OutboundState {
                closed: false,
                ordered: VecDeque::new(),
                ordered_bytes: 0,
                ephemeral: VecDeque::new(),
                ephemeral_bytes: 0,
            })),
            notify: Arc::new(Notify::new()),
            conn_cancel,
        }
    }

    fn send_line(&self, line: String, class: OutboundClass) -> SendOutcome {
        let line_len = line.len();
        if line_len > self.limits.max_frame_bytes {
            lody_telemetry::tracing::warn!(
                conn_id = self.conn_id,
                frame_bytes = line_len,
                max_frame_bytes = self.limits.max_frame_bytes,
                "data_plane outbound frame exceeded max_frame_bytes; rejecting frame"
            );
            return SendOutcome::FrameTooLarge;
        }

        let outcome = {
            let mut state = self.state.lock();
            if state.closed {
                return SendOutcome::AlreadyClosed;
            }
            match class {
                OutboundClass::Ephemeral => {
                    if line_len > self.limits.max_ephemeral_bytes {
                        lody_telemetry::tracing::debug!(
                            conn_id = self.conn_id,
                            frame_bytes = line_len,
                            max_ephemeral_bytes = self.limits.max_ephemeral_bytes,
                            "data_plane ephemeral frame exceeded ephemeral budget; dropping frame"
                        );
                        return SendOutcome::FrameTooLarge;
                    }
                    let mut evicted_count = 0usize;
                    while state.ephemeral.len() >= self.limits.max_ephemeral_frames
                        || state.ephemeral_bytes + line_len > self.limits.max_ephemeral_bytes
                    {
                        let Some(evicted) = state.ephemeral.pop_front() else {
                            break;
                        };
                        state.ephemeral_bytes = state.ephemeral_bytes.saturating_sub(evicted.len());
                        evicted_count += 1;
                    }
                    if evicted_count > 0 {
                        lody_telemetry::tracing::debug!(
                            conn_id = self.conn_id,
                            evicted_count,
                            "data_plane evicted stale ephemeral frames for slow reader"
                        );
                    }
                    state.ephemeral_bytes += line_len;
                    state.ephemeral.push_back(line);
                    SendOutcome::Enqueued
                }
                OutboundClass::OrderedRoom => {
                    if state.ordered.len() >= self.limits.max_queued_frames
                        || state.ordered_bytes + line_len > self.limits.max_queued_bytes
                    {
                        let dropped_bytes = state.ordered_bytes + state.ephemeral_bytes;
                        let dropped_frames = state.ordered.len() + state.ephemeral.len();
                        state.closed = true;
                        state.ordered.clear();
                        state.ordered_bytes = 0;
                        state.ephemeral.clear();
                        state.ephemeral_bytes = 0;
                        lody_telemetry::tracing::warn!(
                            conn_id = self.conn_id,
                            dropped_frames,
                            dropped_bytes,
                            incoming_bytes = line_len,
                            max_queued_frames = self.limits.max_queued_frames,
                            max_queued_bytes = self.limits.max_queued_bytes,
                            "data_plane disconnecting slow consumer to prevent unbounded memory growth"
                        );
                        SendOutcome::SlowConsumerDisconnected
                    } else {
                        state.ordered_bytes += line_len;
                        state.ordered.push_back(line);
                        SendOutcome::Enqueued
                    }
                }
                OutboundClass::Control => {
                    // Critical control signals (`error`, `pong`) get a small reserved headroom
                    // above `max_queued_bytes` so they are not silently dropped at the edge.
                    let control_frame_cap = self.limits.max_queued_frames.saturating_add(16);
                    let control_byte_cap = self.limits.max_queued_bytes.saturating_add(64 * 1024);
                    if state.ordered.len() >= control_frame_cap
                        || state.ordered_bytes + line_len > control_byte_cap
                    {
                        state.closed = true;
                        state.ordered.clear();
                        state.ordered_bytes = 0;
                        state.ephemeral.clear();
                        state.ephemeral_bytes = 0;
                        lody_telemetry::tracing::warn!(
                            conn_id = self.conn_id,
                            incoming_bytes = line_len,
                            "data_plane disconnecting unresponsive reader after control reserve exhausted"
                        );
                        SendOutcome::SlowConsumerDisconnected
                    } else {
                        state.ordered_bytes += line_len;
                        state.ordered.push_back(line);
                        SendOutcome::Enqueued
                    }
                }
            }
        };

        match outcome {
            SendOutcome::Enqueued => self.notify.notify_one(),
            SendOutcome::SlowConsumerDisconnected => {
                self.conn_cancel.cancel();
            }
            SendOutcome::FrameTooLarge | SendOutcome::AlreadyClosed => {}
        }
        outcome
    }

    fn send_serialized<T: serde::Serialize>(&self, value: &T, class: OutboundClass) -> SendOutcome {
        let Ok(mut line) = serde_json::to_string(value) else {
            return SendOutcome::FrameTooLarge;
        };
        line.push('\n');
        self.send_line(line, class)
    }

    fn pop_next(&self) -> Option<String> {
        let mut state = self.state.lock();
        if state.closed {
            return None;
        }
        if let Some(line) = state.ordered.pop_front() {
            state.ordered_bytes = state.ordered_bytes.saturating_sub(line.len());
            return Some(line);
        }
        if let Some(line) = state.ephemeral.pop_front() {
            state.ephemeral_bytes = state.ephemeral_bytes.saturating_sub(line.len());
            return Some(line);
        }
        None
    }

    fn close(&self) {
        {
            let mut state = self.state.lock();
            state.closed = true;
            state.ordered.clear();
            state.ordered_bytes = 0;
            state.ephemeral.clear();
            state.ephemeral_bytes = 0;
        }
        self.notify.notify_one();
    }

    fn is_closed(&self) -> bool {
        self.state.lock().closed
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DataPlaneErrorFrame<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    protocol_version: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    workspace_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    peer_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    request_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    room: Option<&'a Value>,
    code: &'a str,
    message: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    terminal: Option<bool>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DataPlaneRoomStatusFrame<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    protocol_version: u64,
    workspace_id: &'a str,
    peer_id: &'a str,
    room: &'a Value,
    status: &'a str,
}

#[allow(clippy::too_many_arguments)]
fn send_room_error(
    tx: &ConnectionSender,
    workspace_id: &str,
    peer_id: &str,
    request_id: Option<&str>,
    room_val: &Value,
    code: &str,
    message: &str,
    terminal: bool,
) -> SendOutcome {
    tx.send_serialized(
        &DataPlaneErrorFrame {
            kind: "error",
            protocol_version: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
            workspace_id: Some(workspace_id),
            peer_id: Some(peer_id),
            request_id,
            room: Some(room_val),
            code,
            message,
            terminal: terminal.then_some(true),
        },
        OutboundClass::Control,
    )
}

fn send_room_status(
    tx: &ConnectionSender,
    workspace_id: &str,
    peer_id: &str,
    room_val: &Value,
    status: &str,
    class: OutboundClass,
) -> SendOutcome {
    tx.send_serialized(
        &DataPlaneRoomStatusFrame {
            kind: "room-status",
            protocol_version: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
            workspace_id,
            peer_id,
            room: room_val,
            status,
        },
        class,
    )
}

#[derive(Clone)]
pub struct LocalMachineDataPlaneConfig {
    pub registration: LocalMachineRegistration,
    pub workspace_owners: BTreeMap<String, String>,
    pub machine_monitor_sampler: Option<Arc<dyn MachineMonitorSampler>>,
    pub defer_initial_registration: bool,
    pub clock: Arc<dyn ClockPort>,
    pub ids: Arc<dyn IdGeneratorPort>,
}

/// Resolves the local Loro data-plane endpoint using explicit S1 private roots on Unix
/// (never falling back to a shared world-writable `/tmp`) or a per-`data_dir` Windows Named Pipe.
pub fn resolve_data_plane_socket_path_with_roots(
    data_dir: &Path,
    namespace: &str,
    #[cfg_attr(not(unix), allow(unused_variables))] runtime_dir: Option<&Path>,
    #[cfg_attr(not(unix), allow(unused_variables))] temp_dir: Option<&Path>,
    #[cfg_attr(not(unix), allow(unused_variables))] home_dir: Option<&Path>,
) -> io::Result<PathBuf> {
    let run_dir = data_dir.join("run");
    #[cfg(unix)]
    {
        crate::socket_paths::ensure_private_dir_entry(&run_dir)?;
        let primary = run_dir.join(format!("{namespace}-loro-data-plane.sock"));
        if path_byte_len(&primary) <= MAX_UNIX_SOCKET_PATH_BYTES {
            return Ok(primary);
        }

        let short_in_run = run_dir.join("dp.sock");
        if path_byte_len(&short_in_run) <= MAX_UNIX_SOCKET_PATH_BYTES {
            return Ok(short_in_run);
        }

        let short_dir =
            resolve_private_short_socket_dir(data_dir, "dp.sock", runtime_dir, temp_dir, home_dir)?;
        Ok(short_dir.join("dp.sock"))
    }
    #[cfg(windows)]
    {
        fs::create_dir_all(&run_dir)?;
        let suffix = crate::socket_paths::full_data_dir_hash(data_dir);
        Ok(PathBuf::from(format!(
            r"\\.\pipe\{namespace}-loro-data-plane-{suffix}"
        )))
    }
    #[cfg(all(not(unix), not(windows)))]
    {
        drop((run_dir, namespace, runtime_dir, temp_dir, home_dir));
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "local Loro data-plane endpoint is unsupported on this platform",
        ))
    }
}

pub fn resolve_data_plane_socket_path(data_dir: &Path, namespace: &str) -> io::Result<PathBuf> {
    let runtime_dir = lody_env::xdg_runtime_dir();
    let temp_dir = std::env::temp_dir();
    let home_dir = lody_env::home_dir();
    resolve_data_plane_socket_path_with_roots(
        data_dir,
        namespace,
        runtime_dir.as_deref(),
        Some(temp_dir.as_path()),
        home_dir.as_deref(),
    )
}

#[derive(Clone)]
struct PeerSubscription {
    conn_id: u64,
    peer_id: String,
    last_sent_version: Option<String>,
    tx: ConnectionSender,
}

#[derive(Default)]
struct ChunkAssembly {
    transfer_id: String,
    chunk_count: usize,
    total_bytes: usize,
    parts: BTreeMap<usize, String>,
}

type RoomChangedCallback = Arc<dyn Fn(&WorkspaceId, &DataPlaneRoom) + Send + Sync>;
type RoomObserverCallback = Arc<dyn Fn(&str, &DataPlaneRoom, bool) + Send + Sync>;
type RoomPushLockMap = BTreeMap<(String, DataPlaneRoom), Arc<tokio::sync::Mutex<()>>>;

struct DataPlaneHub {
    sync_port: Arc<dyn DataPlaneSyncPort>,
    local_machine: Mutex<Option<LocalMachineDataPlaneConfig>>,
    limits: DataPlaneLimits,
    clock: Arc<dyn ClockPort>,
    presence_instance_id: Option<String>,
    registered_workspaces: Mutex<BTreeSet<String>>,
    known_workspaces: Mutex<BTreeSet<String>>,
    identity_generation: AtomicU64,
    registration_lock: tokio::sync::Mutex<()>,
    presence_receivers: Mutex<BTreeMap<(u64, String), ConnectionSender>>,
    active_session_presence: Mutex<BTreeMap<(String, String), Value>>,
    on_room_changed: Mutex<Option<RoomChangedCallback>>,
    on_observer_changed: Mutex<Option<RoomObserverCallback>>,
    rooms: Mutex<BTreeMap<(String, DataPlaneRoom), Vec<PeerSubscription>>>,
    room_push_locks: Mutex<RoomPushLockMap>,
    connections: Mutex<BTreeMap<u64, ConnectionSender>>,
    machine_monitor: Mutex<Option<Arc<MachineMonitorPlane>>>,
    transfer_seq: AtomicU64,
}

impl DataPlaneHub {
    fn new(
        sync_port: Arc<dyn DataPlaneSyncPort>,
        local_machine: Option<LocalMachineDataPlaneConfig>,
        limits: DataPlaneLimits,
        shutdown: CancellationToken,
        tracker: &TaskTracker,
    ) -> Arc<Self> {
        let clock: Arc<dyn ClockPort> = local_machine
            .as_ref()
            .map(|cfg| Arc::clone(&cfg.clock))
            .unwrap_or_else(|| Arc::new(VirtualClock::default()));
        let ids: Arc<dyn IdGeneratorPort> = local_machine
            .as_ref()
            .map(|cfg| Arc::clone(&cfg.ids))
            .unwrap_or_else(|| Arc::new(SequentialIdGenerator::default()));
        let presence_instance_id = local_machine.as_ref().map(|_| ids.next_uuid());
        let monitor_setup = local_machine.as_ref().and_then(|cfg| {
            cfg.machine_monitor_sampler
                .as_ref()
                .map(|s| (cfg.registration.machine_id.clone(), Arc::clone(s)))
        });
        let hub = Arc::new(Self {
            sync_port,
            local_machine: Mutex::new(local_machine),
            limits,
            clock: Arc::clone(&clock),
            presence_instance_id,
            registered_workspaces: Mutex::new(BTreeSet::new()),
            known_workspaces: Mutex::new(BTreeSet::new()),
            identity_generation: AtomicU64::new(0),
            registration_lock: tokio::sync::Mutex::new(()),
            presence_receivers: Mutex::new(BTreeMap::new()),
            active_session_presence: Mutex::new(BTreeMap::new()),
            on_room_changed: Mutex::new(None),
            on_observer_changed: Mutex::new(None),
            rooms: Mutex::new(BTreeMap::new()),
            room_push_locks: Mutex::new(BTreeMap::new()),
            connections: Mutex::new(BTreeMap::new()),
            machine_monitor: Mutex::new(None),
            transfer_seq: AtomicU64::new(1),
        });
        if let Some((machine_id, sampler)) = monitor_setup {
            let hub_weak = Arc::downgrade(&hub);
            let broadcast: MachineMonitorBroadcastFn = Arc::new(move |ws_id, data_b64| {
                let Some(hub) = hub_weak.upgrade() else {
                    return;
                };
                let frame = json!({
                    "type": "machine-monitor",
                    "protocolVersion": LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
                    "workspaceId": ws_id,
                    "dataBase64": data_b64,
                });
                if let Ok(mut line) = serde_json::to_string(&frame) {
                    line.push('\n');
                    hub.broadcast_raw(&line);
                }
            });
            let monitor_shutdown = Arc::new(Notify::new());
            let cancel_bridge = shutdown.clone();
            let monitor_notify = Arc::clone(&monitor_shutdown);
            drop(tracker.spawn(async move {
                cancel_bridge.cancelled().await;
                monitor_notify.notify_one();
            }));
            let plane =
                MachineMonitorPlane::new(machine_id, sampler, clock, monitor_shutdown, broadcast);
            *hub.machine_monitor.lock() = Some(plane);
        }
        hub
    }

    fn fire_room_changed(&self, workspace_id: &str, room: &DataPlaneRoom) {
        let cb = self.on_room_changed.lock().clone();
        if let Some(f) = cb {
            f(&WorkspaceId(workspace_id.to_string()), room);
        }
    }

    fn fire_observer_changed(&self, workspace_id: &str, room: &DataPlaneRoom, observed: bool) {
        if !matches!(room, DataPlaneRoom::Doc { doc_id } if doc_id.starts_with("session-")) {
            return;
        }
        let cb = self.on_observer_changed.lock().clone();
        if let Some(f) = cb {
            f(workspace_id, room, observed);
        }
    }

    fn push_session_presence(&self, workspace_id: &str, session_id: &str, status: Option<Value>) {
        let machine_id = self
            .local_machine
            .lock()
            .as_ref()
            .map(|cfg| cfg.registration.machine_id.clone());
        let (Some(machine_id), Some(instance_id)) = (machine_id, &self.presence_instance_id) else {
            return;
        };
        {
            let mut active = self.active_session_presence.lock();
            let key = (workspace_id.to_string(), session_id.to_string());
            match &status {
                Some(s) => {
                    active.insert(key, s.clone());
                }
                None => {
                    active.remove(&key);
                }
            }
        }
        let Ok(Some(data_b64)) = self.sync_port.encode_session_presence(
            &machine_id,
            instance_id,
            session_id,
            status.as_ref(),
            self.clock.now_epoch_ms().as_u64(),
        ) else {
            return;
        };
        let targets: Vec<(u64, ConnectionSender)> = {
            let map = self.presence_receivers.lock();
            map.iter()
                .filter(|((_, ws), _)| ws == workspace_id)
                .map(|((conn_id, _), tx)| (*conn_id, tx.clone()))
                .collect()
        };
        let frame = json!({
            "type": "presence",
            "protocolVersion": LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
            "workspaceId": workspace_id,
            "dataBase64": data_b64,
        });
        let mut dead_conns = Vec::new();
        for (conn_id, tx) in targets {
            if send_json_with_class(&tx, &frame, OutboundClass::Ephemeral).is_disconnected() {
                dead_conns.push(conn_id);
            }
        }
        for conn_id in dead_conns {
            self.unregister_connection(conn_id);
        }
    }

    fn registration_for_workspace(&self, workspace_id: &str) -> Option<LocalMachineRegistration> {
        let guard = self.local_machine.lock();
        let cfg = guard.as_ref()?;
        let mut reg = cfg.registration.clone();
        if let Some(owner) = cfg.workspace_owners.get(workspace_id) {
            reg.owner_user_id = owner.clone();
        }
        Some(reg)
    }

    async fn ensure_workspace_registered(&self, workspace_id: &str) {
        self.known_workspaces
            .lock()
            .insert(workspace_id.to_string());
        let _reg_guard = self.registration_lock.lock().await;
        if self.registered_workspaces.lock().contains(workspace_id) {
            return;
        }
        let identity_gen = self.identity_generation.load(Ordering::SeqCst);
        let Some(reg) = self.registration_for_workspace(workspace_id) else {
            return;
        };
        let reg_mid = reg.machine_id.clone();
        let reg_name = reg.machine_name.clone();
        let sync_port = Arc::clone(&self.sync_port);
        let ws = WorkspaceId(workspace_id.to_string());
        let ok = tokio::task::spawn_blocking(move || sync_port.register_local_machine(&ws, &reg))
            .await
            .map(|r| r.is_ok())
            .unwrap_or(false);
        if ok && self.identity_generation.load(Ordering::SeqCst) == identity_gen {
            self.registered_workspaces
                .lock()
                .insert(workspace_id.to_string());
            data_plane_span("register_local_machine", workspace_id, "meta").in_scope(|| {
                emit_parity_event(&ParityTraceEvent::MachineRegistered {
                    workspace_id: workspace_id.to_string(),
                    machine_id: reg_mid,
                    machine_name: reg_name,
                });
            });
        }
    }

    fn send_presence_now(&self, workspace_id: &str, tx: &ConnectionSender) {
        let machine_id = self
            .local_machine
            .lock()
            .as_ref()
            .map(|cfg| cfg.registration.machine_id.clone());
        let (Some(machine_id), Some(instance_id)) = (machine_id, &self.presence_instance_id) else {
            return;
        };
        if let Ok(Some(data_b64)) = self.sync_port.encode_local_machine_presence(
            &machine_id,
            instance_id,
            self.clock.now_epoch_ms().as_u64(),
        ) {
            let outcome = send_json_with_class(
                tx,
                &json!({
                    "type": "presence",
                    "protocolVersion": LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
                    "workspaceId": workspace_id,
                    "dataBase64": data_b64,
                }),
                OutboundClass::Ephemeral,
            );
            if outcome == SendOutcome::Enqueued {
                emit_parity_event(&ParityTraceEvent::PresencePublished {
                    workspace_id: workspace_id.to_string(),
                    machine_id,
                    online: true,
                });
            }
        }
    }

    fn register_presence_receiver(
        &self,
        conn_id: u64,
        workspace_id: &str,
        tx: &ConnectionSender,
        force_push: bool,
    ) {
        if self.local_machine.lock().is_none() || self.presence_instance_id.is_none() {
            return;
        }
        let key = (conn_id, workspace_id.to_string());
        let is_new = {
            let mut map = self.presence_receivers.lock();
            if let std::collections::btree_map::Entry::Vacant(e) = map.entry(key) {
                e.insert(tx.clone());
                true
            } else {
                false
            }
        };
        if is_new || force_push {
            self.send_presence_now(workspace_id, tx);
        }
    }

    fn broadcast_presence_heartbeat(&self) {
        let machine_id = self
            .local_machine
            .lock()
            .as_ref()
            .map(|cfg| cfg.registration.machine_id.clone());
        let (Some(machine_id), Some(instance_id)) = (machine_id, &self.presence_instance_id) else {
            return;
        };
        let targets: Vec<(u64, String, ConnectionSender)> = {
            let map = self.presence_receivers.lock();
            map.iter()
                .map(|((conn_id, ws), tx)| (*conn_id, ws.clone(), tx.clone()))
                .collect()
        };
        if targets.is_empty() {
            return;
        }
        let Ok(Some(data_b64)) = self.sync_port.encode_local_machine_presence(
            &machine_id,
            instance_id,
            self.clock.now_epoch_ms().as_u64(),
        ) else {
            return;
        };
        let mut dead_conns = BTreeSet::new();
        for (conn_id, workspace_id, tx) in &targets {
            if send_json_with_class(
                tx,
                &json!({
                    "type": "presence",
                    "protocolVersion": LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
                    "workspaceId": workspace_id,
                    "dataBase64": data_b64,
                }),
                OutboundClass::Ephemeral,
            )
            .is_disconnected()
            {
                dead_conns.insert(*conn_id);
            }
        }
        let active_sessions: Vec<(String, String, Value)> = {
            let map = self.active_session_presence.lock();
            map.iter()
                .map(|((ws, sid), st)| (ws.clone(), sid.clone(), st.clone()))
                .collect()
        };
        let now_ms = self.clock.now_epoch_ms().as_u64();
        for (ws_id, sid, st) in active_sessions {
            if let Ok(Some(sess_b64)) = self.sync_port.encode_session_presence(
                &machine_id,
                instance_id,
                &sid,
                Some(&st),
                now_ms,
            ) {
                for (conn_id, target_ws, tx) in &targets {
                    if target_ws == &ws_id
                        && !dead_conns.contains(conn_id)
                        && send_json_with_class(
                            tx,
                            &json!({
                                "type": "presence",
                                "protocolVersion": LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
                                "workspaceId": target_ws,
                                "dataBase64": sess_b64,
                            }),
                            OutboundClass::Ephemeral,
                        )
                        .is_disconnected()
                    {
                        dead_conns.insert(*conn_id);
                    }
                }
            }
        }
        for conn_id in dead_conns {
            self.unregister_connection(conn_id);
        }
    }

    fn next_transfer_id(&self) -> String {
        let n = self.transfer_seq.fetch_add(1, Ordering::Relaxed);
        format!("rs-xfer-{n}")
    }

    fn register_connection(&self, conn_id: u64, tx: ConnectionSender) {
        self.connections.lock().insert(conn_id, tx);
    }

    fn unregister_connection(&self, conn_id: u64) {
        if let Some(tx) = self.connections.lock().remove(&conn_id) {
            tx.close();
        }
        self.presence_receivers
            .lock()
            .retain(|(id, _), _| *id != conn_id);
        let emptied = {
            let mut rooms = self.rooms.lock();
            let mut emptied = Vec::new();
            rooms.retain(|(ws, room), subs| {
                let had_subs = !subs.is_empty();
                subs.retain(|s| s.conn_id != conn_id);
                if had_subs && subs.is_empty() {
                    emptied.push((ws.clone(), room.clone()));
                }
                !subs.is_empty()
            });
            emptied
        };
        for (ws, room) in emptied {
            self.fire_observer_changed(&ws, &room, false);
        }
    }

    fn subscribe(
        &self,
        conn_id: u64,
        workspace_id: &str,
        peer_id: &str,
        room: &DataPlaneRoom,
        last_sent_version: Option<String>,
        tx: ConnectionSender,
    ) -> bool {
        let mut rooms = self.rooms.lock();
        let list = rooms
            .entry((workspace_id.to_string(), room.clone()))
            .or_default();
        let became_observed = list.is_empty();
        if let Some(existing) = list
            .iter_mut()
            .find(|s| s.conn_id == conn_id && s.peer_id == peer_id)
        {
            existing.last_sent_version = last_sent_version;
            existing.tx = tx;
        } else {
            list.push(PeerSubscription {
                conn_id,
                peer_id: peer_id.to_string(),
                last_sent_version,
                tx,
            });
        }
        became_observed
    }

    fn update_peer_version(
        &self,
        conn_id: u64,
        workspace_id: &str,
        peer_id: &str,
        room: &DataPlaneRoom,
        version: Option<String>,
    ) {
        let mut rooms = self.rooms.lock();
        if let Some(list) = rooms.get_mut(&(workspace_id.to_string(), room.clone()))
            && let Some(sub) = list
                .iter_mut()
                .find(|s| s.conn_id == conn_id && s.peer_id == peer_id)
        {
            sub.last_sent_version = version;
        }
    }

    fn leave(&self, conn_id: u64, workspace_id: &str, peer_id: &str, room: &DataPlaneRoom) {
        let emptied = {
            let mut rooms = self.rooms.lock();
            let mut emptied = false;
            if let Some(list) = rooms.get_mut(&(workspace_id.to_string(), room.clone())) {
                let had_subs = !list.is_empty();
                list.retain(|s| !(s.conn_id == conn_id && s.peer_id == peer_id));
                if list.is_empty() {
                    rooms.remove(&(workspace_id.to_string(), room.clone()));
                    emptied = had_subs;
                }
            }
            emptied
        };
        if emptied {
            self.fire_observer_changed(workspace_id, room, false);
        }
    }

    fn detach(&self, conn_id: u64, workspace_id: &str, peer_id: &str) {
        let emptied = {
            let mut rooms = self.rooms.lock();
            let mut emptied = Vec::new();
            rooms.retain(|(ws, room), list| {
                let had_subs = !list.is_empty();
                if ws == workspace_id {
                    list.retain(|s| !(s.conn_id == conn_id && s.peer_id == peer_id));
                }
                if had_subs && list.is_empty() {
                    emptied.push((ws.clone(), room.clone()));
                }
                !list.is_empty()
            });
            emptied
        };
        for (ws, room) in emptied {
            self.fire_observer_changed(&ws, &room, false);
        }
    }

    fn other_subscribers(
        &self,
        workspace_id: &str,
        room: &DataPlaneRoom,
        exclude_peer_id: &str,
    ) -> Vec<PeerSubscription> {
        let rooms = self.rooms.lock();
        rooms
            .get(&(workspace_id.to_string(), room.clone()))
            .map(|list| {
                list.iter()
                    .filter(|s| s.peer_id != exclude_peer_id)
                    .cloned()
                    .collect()
            })
            .unwrap_or_default()
    }

    fn room_push_lock(
        &self,
        workspace_id: &str,
        room: &DataPlaneRoom,
    ) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.room_push_locks.lock();
        Arc::clone(
            locks
                .entry((workspace_id.to_string(), room.clone()))
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
        )
    }

    fn all_subscribers(&self, workspace_id: &str, room: &DataPlaneRoom) -> Vec<PeerSubscription> {
        let rooms = self.rooms.lock();
        rooms
            .get(&(workspace_id.to_string(), room.clone()))
            .cloned()
            .unwrap_or_default()
    }

    fn broadcast_raw(&self, line: &str) {
        let targets: Vec<(u64, ConnectionSender)> = {
            let conns = self.connections.lock();
            conns
                .iter()
                .map(|(conn_id, tx)| (*conn_id, tx.clone()))
                .collect()
        };
        let mut dead_conns = Vec::new();
        for (conn_id, tx) in targets {
            if tx
                .send_line(line.to_string(), OutboundClass::Ephemeral)
                .is_disconnected()
            {
                dead_conns.push(conn_id);
            }
        }
        for conn_id in dead_conns {
            self.unregister_connection(conn_id);
        }
    }
}

#[derive(Clone)]
pub struct DataPlaneBroadcaster {
    hub: Arc<DataPlaneHub>,
}

impl DataPlaneBroadcaster {
    pub fn set_room_changed_callback(&self, cb: RoomChangedCallback) {
        *self.hub.on_room_changed.lock() = Some(cb);
    }

    pub fn set_room_observer_callback(&self, cb: RoomObserverCallback) {
        *self.hub.on_observer_changed.lock() = Some(cb);
    }

    pub fn clear_callbacks(&self) {
        *self.hub.on_room_changed.lock() = None;
        *self.hub.on_observer_changed.lock() = None;
    }

    pub async fn update_local_machine_identity(
        &self,
        owner_user_id: String,
        machine_name: String,
        workspace_owners: BTreeMap<String, String>,
    ) {
        let reregistered_workspaces = {
            let _reg_guard = self.hub.registration_lock.lock().await;
            let identity_gen = self.hub.identity_generation.fetch_add(1, Ordering::SeqCst) + 1;
            if let Some(cfg) = self.hub.local_machine.lock().as_mut() {
                cfg.registration.owner_user_id = owner_user_id;
                cfg.registration.machine_name = machine_name;
                cfg.workspace_owners = workspace_owners;
            }
            let mut targets: BTreeSet<String> = self.hub.registered_workspaces.lock().clone();
            targets.extend(self.hub.known_workspaces.lock().iter().cloned());
            targets.extend(self.hub.rooms.lock().keys().map(|(ws, _)| ws.clone()));
            targets.extend(
                self.hub
                    .presence_receivers
                    .lock()
                    .keys()
                    .map(|(_, ws)| ws.clone()),
            );
            self.hub.registered_workspaces.lock().clear();

            let mut updated = Vec::new();
            for ws_id in targets {
                let Some(reg) = self.hub.registration_for_workspace(&ws_id) else {
                    continue;
                };
                let reg_mid = reg.machine_id.clone();
                let reg_name = reg.machine_name.clone();
                let sync_port = Arc::clone(&self.hub.sync_port);
                let ws = WorkspaceId(ws_id.clone());
                let ok = tokio::task::spawn_blocking(move || {
                    sync_port.register_local_machine(&ws, &reg)
                })
                .await
                .map(|r| r.is_ok())
                .unwrap_or(false);
                if ok && self.hub.identity_generation.load(Ordering::SeqCst) == identity_gen {
                    self.hub.registered_workspaces.lock().insert(ws_id.clone());
                    data_plane_span("register_local_machine", &ws_id, "meta").in_scope(|| {
                        emit_parity_event(&ParityTraceEvent::MachineRegistered {
                            workspace_id: ws_id.clone(),
                            machine_id: reg_mid,
                            machine_name: reg_name,
                        });
                    });
                    updated.push(ws_id);
                }
            }
            updated
        };
        for ws_id in reregistered_workspaces {
            self.hub.fire_room_changed(&ws_id, &DataPlaneRoom::Meta);
            self.notify_room_updated(&ws_id, DataPlaneRoom::Meta).await;
        }
    }

    #[cfg(test)]
    pub(crate) fn active_connection_count(&self) -> usize {
        self.hub.connections.lock().len()
    }

    #[cfg(test)]
    pub(crate) fn room_subscriber_count(&self, workspace_id: &str, room: &DataPlaneRoom) -> usize {
        self.hub
            .rooms
            .lock()
            .get(&(workspace_id.to_string(), room.clone()))
            .map_or(0, Vec::len)
    }

    pub async fn notify_room_updated(&self, workspace_id: &str, room: DataPlaneRoom) {
        let room_lock = self.hub.room_push_lock(workspace_id, &room);
        let _guard = room_lock.lock().await;
        let subs = self.hub.all_subscribers(workspace_id, &room);
        if subs.is_empty() {
            return;
        }
        let room_val = serde_json::to_value(&room).unwrap_or(Value::Null);
        let mut dead_conns = BTreeSet::new();
        for sub in subs {
            if dead_conns.contains(&sub.conn_id) {
                continue;
            }
            let sync_port = Arc::clone(&self.hub.sync_port);
            let ws_owned = WorkspaceId(workspace_id.to_string());
            let room_owned = room.clone();
            let last_ver = sub.last_sent_version.clone();
            let exp = tokio::task::spawn_blocking(move || {
                sync_port.export_room_delta(&ws_owned, &room_owned, last_ver.as_deref())
            })
            .await;
            if let Ok(Ok(res)) = exp {
                self.hub.update_peer_version(
                    sub.conn_id,
                    workspace_id,
                    &sub.peer_id,
                    &room,
                    res.server_version.clone(),
                );
                if let Some(delta) = res.payload {
                    let upd_envelope = build_data_plane_envelope(
                        "update",
                        workspace_id,
                        &sub.peer_id,
                        &room_val,
                        None,
                        res.server_version.as_deref(),
                    );
                    let payload_budget = compute_payload_budget(&self.hub.limits, &upd_envelope);
                    match encode_delta_payloads(&self.hub, delta, payload_budget) {
                        Ok(payloads) => {
                            for (idx, pl) in payloads.into_iter().enumerate() {
                                let mut upd = build_data_plane_envelope(
                                    "update",
                                    workspace_id,
                                    &sub.peer_id,
                                    &room_val,
                                    None,
                                    if idx == 0 {
                                        res.server_version.as_deref()
                                    } else {
                                        None
                                    },
                                );
                                upd.insert("payload".to_string(), pl);
                                match send_json_with_class(
                                    &sub.tx,
                                    &Value::Object(upd),
                                    OutboundClass::OrderedRoom,
                                ) {
                                    SendOutcome::Enqueued => {}
                                    SendOutcome::FrameTooLarge => {
                                        send_room_error(
                                            &sub.tx,
                                            workspace_id,
                                            &sub.peer_id,
                                            None,
                                            &room_val,
                                            LOCAL_LORO_DATA_PLANE_PAYLOAD_TOO_LARGE,
                                            "Outbound data-plane update exceeded frame budget",
                                            true,
                                        );
                                        send_room_status(
                                            &sub.tx,
                                            workspace_id,
                                            &sub.peer_id,
                                            &room_val,
                                            "error",
                                            OutboundClass::Control,
                                        );
                                        self.hub.leave(
                                            sub.conn_id,
                                            workspace_id,
                                            &sub.peer_id,
                                            &room,
                                        );
                                        break;
                                    }
                                    SendOutcome::SlowConsumerDisconnected
                                    | SendOutcome::AlreadyClosed => {
                                        dead_conns.insert(sub.conn_id);
                                        break;
                                    }
                                }
                            }
                        }
                        Err(code) => {
                            send_room_error(
                                &sub.tx,
                                workspace_id,
                                &sub.peer_id,
                                None,
                                &room_val,
                                code,
                                "Room delta exceeds local data-plane frame budget",
                                true,
                            );
                            send_room_status(
                                &sub.tx,
                                workspace_id,
                                &sub.peer_id,
                                &room_val,
                                "error",
                                OutboundClass::Control,
                            );
                            self.hub
                                .leave(sub.conn_id, workspace_id, &sub.peer_id, &room);
                        }
                    }
                }
            }
        }
        for conn_id in dead_conns {
            self.hub.unregister_connection(conn_id);
        }
    }
}

impl DataPlanePushSink for DataPlaneBroadcaster {
    fn notify_room_updated(&self, workspace_id: &str, room: DataPlaneRoom) {
        let this = self.clone();
        let ws = workspace_id.to_string();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                this.notify_room_updated(&ws, room).await;
            });
        }
    }

    fn push_session_presence(&self, workspace_id: &str, session_id: &str, status: Option<Value>) {
        self.hub
            .push_session_presence(workspace_id, session_id, status);
    }
}

pub(crate) struct CompositePushSink {
    local: Arc<dyn DataPlanePushSink>,
    remote: Arc<dyn DataPlanePushSink>,
}

impl CompositePushSink {
    pub(crate) fn new(
        local: Arc<dyn DataPlanePushSink>,
        remote: Arc<dyn DataPlanePushSink>,
    ) -> Self {
        Self { local, remote }
    }
}

impl DataPlanePushSink for CompositePushSink {
    fn notify_room_updated(&self, workspace_id: &str, room: DataPlaneRoom) {
        self.local.notify_room_updated(workspace_id, room.clone());
        self.remote.notify_room_updated(workspace_id, room);
    }

    fn push_session_presence(&self, workspace_id: &str, session_id: &str, status: Option<Value>) {
        self.local
            .push_session_presence(workspace_id, session_id, status.clone());
        self.remote
            .push_session_presence(workspace_id, session_id, status);
    }

    fn retain_room_observer(&self, workspace_id: &str, room: DataPlaneRoom) {
        self.remote.retain_room_observer(workspace_id, room);
    }

    fn release_room_observer(&self, workspace_id: &str, room: DataPlaneRoom) {
        self.remote.release_room_observer(workspace_id, room);
    }

    fn room_observer_generation(
        &self,
        workspace_id: &str,
        room: &DataPlaneRoom,
    ) -> RoomObserverGeneration {
        self.remote.room_observer_generation(workspace_id, room)
    }

    fn sync_room_for_read_blocking(
        &self,
        workspace_id: &str,
        room: DataPlaneRoom,
        timeout_ms: u64,
        retain_ms: u64,
    ) -> PortResult<()> {
        self.remote
            .sync_room_for_read_blocking(workspace_id, room, timeout_ms, retain_ms)
    }
}

pub(crate) fn write_remote_workspace_catalog(
    catalog_path: &Path,
    machine_id: &str,
    fallback_machine_name: &str,
    bootstrap: &RemoteCatalogBootstrap,
    now_ms: u64,
) {
    let mut catalog = fs::read_to_string(catalog_path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| {
            let mut catalog = serde_json::Map::new();
            catalog.insert("version".to_string(), Value::from(1));
            catalog.insert("workspaces".to_string(), Value::Array(Vec::new()));
            Value::Object(catalog)
        });
    let existing_name = catalog
        .pointer("/machine/machineName")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let machine_name = bootstrap
        .machine_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or(existing_name)
        .unwrap_or_else(|| fallback_machine_name.to_string());
    let mut workspaces: BTreeMap<String, Value> = catalog
        .get("workspaces")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|workspace| {
            let id = workspace
                .get("workspaceId")
                .and_then(Value::as_str)?
                .to_string();
            Some((id, workspace.clone()))
        })
        .collect();
    let remote_ids: BTreeSet<&str> = bootstrap
        .workspaces
        .iter()
        .map(|workspace| workspace.workspace_id.as_str())
        .collect();

    for ws in &bootstrap.workspaces {
        let existing = workspaces.get(&ws.workspace_id).filter(|workspace| {
            has_e2ee_evidence(workspace)
                || workspace
                    .get("contentMode")
                    .and_then(Value::as_str)
                    .is_some_and(|mode| mode != "plaintext")
        });
        if existing.is_some() {
            lody_telemetry::tracing::warn!(
                workspace_id = %ws.workspace_id,
                "preserving locally encrypted or unknown-mode workspace outside plaintext catalog refresh"
            );
            continue;
        }

        let mut workspace = workspaces.remove(&ws.workspace_id).unwrap_or_else(|| {
            Value::Object(serde_json::Map::from_iter([(
                "workspaceId".to_string(),
                Value::String(ws.workspace_id.clone()),
            )]))
        });
        if let Some(fields) = workspace.as_object_mut() {
            fields.insert(
                "workspaceId".to_string(),
                Value::String(ws.workspace_id.clone()),
            );
            fields.insert("name".to_string(), Value::String(ws.name.clone()));
            fields.insert("slug".to_string(), Value::String(ws.slug.clone()));
            fields.insert("role".to_string(), Value::String(ws.role.clone()));
            fields.insert(
                "contentMode".to_string(),
                Value::String("plaintext".to_string()),
            );
            fields.insert("state".to_string(), Value::String("active".to_string()));
            fields.insert("cachedAt".to_string(), Value::from(now_ms));
            let machine = fields
                .entry("machine".to_string())
                .or_insert_with(|| Value::Object(serde_json::Map::new()));
            if let Some(machine) = machine.as_object_mut() {
                machine.insert(
                    "machineId".to_string(),
                    Value::String(machine_id.to_string()),
                );
                machine.insert(
                    "machineName".to_string(),
                    Value::String(machine_name.clone()),
                );
                machine.insert("cachedAt".to_string(), Value::from(now_ms));
            }
            fields.remove("remoteMissingAt");
        }
        workspaces.insert(ws.workspace_id.clone(), workspace);
    }

    for (workspace_id, workspace) in &mut workspaces {
        let is_local_workspace = workspace_id.starts_with("lw_")
            || workspace.get("slug").and_then(Value::as_str) == Some("local");
        if remote_ids.contains(workspace_id.as_str())
            || has_e2ee_evidence(workspace)
            || is_local_workspace
        {
            continue;
        }
        if let Some(fields) = workspace.as_object_mut()
            && fields.get("state").and_then(Value::as_str) != Some("archived")
        {
            fields.insert(
                "state".to_string(),
                Value::String("remote_missing".to_string()),
            );
            fields
                .entry("remoteMissingAt".to_string())
                .or_insert_with(|| Value::from(now_ms));
        }
    }

    if let Some(root) = catalog.as_object_mut() {
        let identity = root
            .entry("identity".to_string())
            .or_insert_with(|| Value::Object(serde_json::Map::new()));
        if let Some(identity) = identity.as_object_mut() {
            identity.insert(
                "userId".to_string(),
                Value::String(bootstrap.user_id.clone()),
            );
        }
        let machine = root
            .entry("machine".to_string())
            .or_insert_with(|| Value::Object(serde_json::Map::new()));
        if let Some(machine) = machine.as_object_mut() {
            machine.insert(
                "machineId".to_string(),
                Value::String(machine_id.to_string()),
            );
            machine.insert(
                "machineName".to_string(),
                Value::String(machine_name.clone()),
            );
        }
        root.insert(
            "workspaces".to_string(),
            Value::Array(workspaces.into_values().collect()),
        );
    }
    let tmp_catalog = catalog_path.with_extension("json.tmp");
    if let Ok(raw_cat) = serde_json::to_vec_pretty(&catalog)
        && fs::write(&tmp_catalog, raw_cat).is_ok()
    {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&tmp_catalog, fs::Permissions::from_mode(0o600))
                .log_debug_if_err("data_plane.chmod_catalog_tmp");
        }
        fs::rename(&tmp_catalog, catalog_path).log_warn_if_err("data_plane.rename_catalog");
    }
}

pub(crate) fn has_e2ee_evidence(workspace: &Value) -> bool {
    workspace.get("contentMode").and_then(Value::as_str) == Some("e2ee")
        || workspace
            .get("genesisHash")
            .and_then(Value::as_str)
            .is_some_and(|hash| !hash.trim().is_empty())
        || ["e2eeBinding", "e2ee", "encryption"]
            .iter()
            .any(|key| workspace.get(*key).is_some_and(|value| !value.is_null()))
}

pub(crate) fn read_cached_remote_workspace_catalog(
    catalog_path: &Path,
) -> Option<RemoteCatalogBootstrap> {
    let catalog: Value = serde_json::from_str(&fs::read_to_string(catalog_path).ok()?).ok()?;
    let user_id = catalog
        .pointer("/identity/userId")
        .and_then(Value::as_str)
        .filter(|user_id| !user_id.trim().is_empty())?
        .to_string();
    let machine_name = catalog
        .pointer("/machine/machineName")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let workspaces = catalog
        .get("workspaces")
        .and_then(Value::as_array)?
        .iter()
        .filter(|workspace| {
            workspace
                .get("state")
                .and_then(Value::as_str)
                .unwrap_or("active")
                == "active"
                && workspace.get("contentMode").and_then(Value::as_str) == Some("plaintext")
                && !has_e2ee_evidence(workspace)
        })
        .filter_map(|workspace| {
            Some(lody_app::RemoteCatalogWorkspace {
                workspace_id: workspace.get("workspaceId")?.as_str()?.to_string(),
                name: workspace.get("name")?.as_str()?.to_string(),
                slug: workspace
                    .get("slug")
                    .and_then(Value::as_str)
                    .filter(|slug| !slug.is_empty())
                    .or_else(|| workspace.get("workspaceId").and_then(Value::as_str))?
                    .to_string(),
                role: workspace
                    .get("role")
                    .and_then(Value::as_str)
                    .unwrap_or("member")
                    .to_string(),
            })
        })
        .collect();
    Some(RemoteCatalogBootstrap {
        user_id,
        machine_name,
        workspaces,
    })
}

pub(crate) fn ensure_local_identity_and_catalog(
    data_dir: &Path,
    catalog_path: &Path,
    machine_id: &str,
    default_machine_name: &str,
    derived_user_id: &str,
    derived_workspace_id: &str,
    now_ms: u64,
) -> String {
    let identity_path = data_dir.join("local-identity.json");
    let uid = fs::read_to_string(&identity_path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|parsed| {
            parsed
                .get("userId")
                .and_then(Value::as_str)
                .filter(|s| s.starts_with("local:"))
                .map(ToOwned::to_owned)
        })
        .unwrap_or_else(|| {
            let tmp_id = data_dir.join("local-identity.json.tmp");
            let doc = json!({
                "userId": derived_user_id,
                "createdAt": lody_telemetry::format_iso_utc_timestamp(now_ms as i64)
            });
            if let Ok(raw_id) = serde_json::to_vec_pretty(&doc)
                && fs::write(&tmp_id, raw_id).is_ok()
            {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    fs::set_permissions(&tmp_id, fs::Permissions::from_mode(0o600))
                        .log_debug_if_err("data_plane.chmod_identity_tmp");
                }
                fs::rename(&tmp_id, &identity_path).log_warn_if_err("data_plane.rename_identity");
            }
            derived_user_id.to_string()
        });
    if !catalog_path.exists() {
        let tmp_catalog = data_dir.join("workspace-catalog.json.tmp");
        let default_catalog = json!({
            "version": 1,
            "identity": { "userId": uid },
            "machine": {
                "machineId": machine_id,
                "machineName": default_machine_name
            },
            "workspaces": [
                {
                    "workspaceId": derived_workspace_id,
                    "name": "Lody",
                    "slug": "local",
                    "role": "owner",
                    "contentMode": "plaintext",
                    "state": "active",
                    "cachedAt": now_ms,
                    "machine": {
                        "machineId": machine_id,
                        "machineName": default_machine_name,
                        "cachedAt": now_ms
                    }
                }
            ],
            "sessions": []
        });
        if let Ok(raw_cat) = serde_json::to_vec_pretty(&default_catalog)
            && fs::write(&tmp_catalog, raw_cat).is_ok()
        {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&tmp_catalog, fs::Permissions::from_mode(0o600))
                    .log_debug_if_err("data_plane.chmod_default_catalog");
            }
            fs::rename(&tmp_catalog, catalog_path)
                .log_warn_if_err("data_plane.rename_default_catalog");
        }
    }
    uid
}

const DATA_PLANE_PAYLOAD_WRAPPER_OVERHEAD_BYTES: usize = 256;

fn build_data_plane_envelope(
    msg_type: &str,
    workspace_id: &str,
    peer_id: &str,
    room_val: &Value,
    request_id: Option<&str>,
    server_version: Option<&str>,
) -> Map<String, Value> {
    let mut map = Map::new();
    map.insert("type".to_string(), Value::String(msg_type.to_string()));
    map.insert(
        "protocolVersion".to_string(),
        Value::from(LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION),
    );
    map.insert(
        "workspaceId".to_string(),
        Value::String(workspace_id.to_string()),
    );
    map.insert("peerId".to_string(), Value::String(peer_id.to_string()));
    if let Some(rid) = request_id {
        map.insert("requestId".to_string(), Value::String(rid.to_string()));
    }
    map.insert("room".to_string(), room_val.clone());
    if let Some(sv) = server_version {
        map.insert("serverVersion".to_string(), Value::String(sv.to_string()));
    }
    map
}

fn compute_payload_budget(limits: &DataPlaneLimits, envelope: &Map<String, Value>) -> usize {
    let Ok(serialized) = serde_json::to_string(&Value::Object(envelope.clone())) else {
        return 0;
    };
    let envelope_bytes = serialized.len().saturating_add(1);
    let remaining = limits
        .max_frame_bytes
        .saturating_sub(envelope_bytes)
        .saturating_sub(DATA_PLANE_PAYLOAD_WRAPPER_OVERHEAD_BYTES);
    limits.max_payload_bytes.min(remaining)
}

fn parse_flock_record_clock(record: &Value) -> Option<(u64, u64, &str)> {
    let clock = record.as_object()?.get("c")?.as_str()?;
    let first_comma = clock.find(',')?;
    if first_comma == 0 {
        return None;
    }
    let rest = &clock[first_comma + 1..];
    let second_rel = rest.find(',')?;
    if second_rel == 0 || second_rel + 1 >= rest.len() {
        return None;
    }
    let physical_time = clock[..first_comma].parse::<u64>().ok()?;
    let logical_counter = rest[..second_rel].parse::<u64>().ok()?;
    let peer_id = &rest[second_rel + 1..];
    Some((physical_time, logical_counter, peer_id))
}

fn chunk_flock_bundle(bundle: &Value, max_bytes: usize) -> Option<Vec<Value>> {
    if max_bytes == 0 {
        return None;
    }
    let serialized = serde_json::to_string(bundle).ok()?;
    if serialized.len() <= max_bytes {
        return Some(vec![bundle.clone()]);
    }
    let obj = bundle.as_object()?;
    let version = obj
        .get("version")
        .cloned()
        .unwrap_or_else(|| Value::from(0));
    let entries = obj.get("entries")?.as_object()?;
    let mut base_obj = Map::new();
    base_obj.insert("version".to_string(), version.clone());
    base_obj.insert("entries".to_string(), Value::Object(Map::new()));
    let base_bytes = serde_json::to_string(&Value::Object(base_obj)).ok()?.len();
    if base_bytes > max_bytes {
        return None;
    }
    // Sort entries by HLC clock ascending before chunking, matching TS
    // `chunkFlockBundle`: if a connection drops mid-catch-up after chunk 0 is
    // imported, the client's version vector stays strictly behind every entry
    // in later chunks so reconnect re-exports them without data loss.
    let mut ordered_entries: Vec<_> = entries
        .iter()
        .map(|(k, v)| (k, v, parse_flock_record_clock(v)))
        .collect();
    ordered_entries.sort_by(|a, b| match (a.2, b.2) {
        (Some(ca), Some(cb)) => ca.cmp(&cb),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => std::cmp::Ordering::Equal,
    });
    let mut chunks = Vec::new();
    let mut current = Map::new();
    let mut current_bytes = base_bytes;
    for (k, v, _) in ordered_entries {
        let entry_size =
            serde_json::to_string(k).ok()?.len() + serde_json::to_string(v).ok()?.len() + 2;
        if base_bytes + entry_size > max_bytes {
            return None;
        }
        if !current.is_empty() && current_bytes + entry_size > max_bytes {
            chunks.push(json!({
                "version": version,
                "entries": Value::Object(std::mem::take(&mut current)),
            }));
            current_bytes = base_bytes;
        }
        current.insert(k.clone(), v.clone());
        current_bytes += entry_size;
    }
    if !current.is_empty() {
        chunks.push(json!({
            "version": version,
            "entries": Value::Object(current),
        }));
    }
    Some(chunks)
}

fn chunk_doc_base64(data_base64: &str, max_bytes: usize, transfer_id: &str) -> Vec<Value> {
    if data_base64.len() <= max_bytes {
        return vec![json!({
            "kind": "doc-update",
            "dataBase64": data_base64,
        })];
    }
    let step = max_bytes.max(1);
    let total = data_base64.len().div_ceil(step);
    let mut out = Vec::with_capacity(total);
    for idx in 0..total {
        let start = idx * step;
        let end = (start + step).min(data_base64.len());
        out.push(json!({
            "kind": "doc-update-chunk",
            "transferId": transfer_id,
            "chunkIndex": idx,
            "chunkCount": total,
            "dataBase64": &data_base64[start..end],
        }));
    }
    out
}

fn encode_delta_payloads(
    hub: &DataPlaneHub,
    delta: DataPlaneDelta,
    max_payload_bytes: usize,
) -> Result<Vec<Value>, &'static str> {
    if max_payload_bytes == 0 {
        return Err(LOCAL_LORO_DATA_PLANE_PAYLOAD_TOO_LARGE);
    }
    match delta {
        DataPlaneDelta::DocUpdate { data_base64 } => {
            if data_base64.len() > hub.limits.max_assembled_bytes {
                return Err(LOCAL_LORO_DATA_PLANE_PAYLOAD_TOO_LARGE);
            }
            let xfer = hub.next_transfer_id();
            let chunks = chunk_doc_base64(&data_base64, max_payload_bytes, &xfer);
            if chunks.len() > hub.limits.max_chunk_count {
                return Err(LOCAL_LORO_DATA_PLANE_PAYLOAD_TOO_LARGE);
            }
            Ok(chunks)
        }
        DataPlaneDelta::FlockJson { bundle } => {
            let Some(chunks) = chunk_flock_bundle(&bundle, max_payload_bytes) else {
                return Err(LOCAL_LORO_DATA_PLANE_PAYLOAD_TOO_LARGE);
            };
            let mut out = Vec::with_capacity(chunks.len());
            for b in chunks {
                let encoded = serde_json::to_value(DataPlaneDelta::FlockJson { bundle: b })
                    .map_err(|_| LOCAL_LORO_DATA_PLANE_PAYLOAD_TOO_LARGE)?;
                out.push(encoded);
            }
            Ok(out)
        }
        DataPlaneDelta::FlockBinary { data_base64 } => {
            if data_base64.len() > max_payload_bytes {
                return Err(LOCAL_LORO_DATA_PLANE_PAYLOAD_TOO_LARGE);
            }
            let encoded = serde_json::to_value(DataPlaneDelta::FlockBinary { data_base64 })
                .map_err(|_| LOCAL_LORO_DATA_PLANE_PAYLOAD_TOO_LARGE)?;
            Ok(vec![encoded])
        }
    }
}

fn send_json_with_class(tx: &ConnectionSender, value: &Value, class: OutboundClass) -> SendOutcome {
    tx.send_serialized(value, class)
}

async fn read_bounded_line<R: AsyncBufReadExt + Unpin>(
    reader: &mut R,
    max_bytes: usize,
) -> io::Result<Option<Result<String, ()>>> {
    let mut buf = Vec::new();
    let mut overflow = false;
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            if buf.is_empty() && !overflow {
                return Ok(None);
            }
            if overflow {
                return Ok(Some(Err(())));
            }
            let text = String::from_utf8_lossy(&buf).into_owned();
            return Ok(Some(Ok(text)));
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            if !overflow {
                if buf.len() + pos > max_bytes {
                    overflow = true;
                    buf.clear();
                } else {
                    buf.extend_from_slice(&available[..pos]);
                }
            }
            reader.consume(pos + 1);
            if overflow {
                return Ok(Some(Err(())));
            }
            if buf.last() == Some(&b'\r') {
                buf.pop();
            }
            let text = String::from_utf8_lossy(&buf).into_owned();
            return Ok(Some(Ok(text)));
        }
        let n = available.len();
        if !overflow {
            if buf.len() + n > max_bytes {
                overflow = true;
                buf.clear();
            } else {
                buf.extend_from_slice(available);
            }
        }
        reader.consume(n);
    }
}

async fn handle_client_line(
    hub: &Arc<DataPlaneHub>,
    conn_id: u64,
    tx: &ConnectionSender,
    assemblies: &mut BTreeMap<(String, String, DataPlaneRoom), ChunkAssembly>,
    line: &str,
) {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return;
    }
    let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
        send_json_with_class(
            tx,
            &json!({
                "type": "error",
                "protocolVersion": LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
                "code": "invalid_message",
                "message": "Invalid JSON message",
            }),
            OutboundClass::Control,
        );
        return;
    };
    let proto = msg.get("protocolVersion").and_then(Value::as_u64);
    if proto != Some(LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION) {
        send_json_with_class(
            tx,
            &json!({
                "type": "error",
                "protocolVersion": LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
                "code": "protocol_version_mismatch",
                "message": "Unsupported local Loro data-plane protocolVersion",
            }),
            OutboundClass::Control,
        );
        return;
    }
    let msg_type = msg.get("type").and_then(Value::as_str).unwrap_or("");
    if msg_type != "ping"
        && let Some(workspace_id) = msg.get("workspaceId").and_then(Value::as_str)
        && !workspace_id.is_empty()
    {
        let force_presence_push = msg_type == "join"
            && msg
                .get("room")
                .and_then(|r| r.get("scope"))
                .and_then(Value::as_str)
                == Some("meta");
        hub.ensure_workspace_registered(workspace_id).await;
        hub.register_presence_receiver(conn_id, workspace_id, tx, force_presence_push);
    }
    match msg_type {
        "ping" => {
            send_json_with_class(
                tx,
                &json!({
                    "type": "pong",
                    "protocolVersion": LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
                }),
                OutboundClass::Control,
            );
        }
        "join" => {
            let Some(workspace_id) = msg.get("workspaceId").and_then(Value::as_str) else {
                return;
            };
            let Some(peer_id) = msg.get("peerId").and_then(Value::as_str) else {
                return;
            };
            let Some(request_id) = msg.get("requestId").and_then(Value::as_str) else {
                return;
            };
            let Ok(room) = serde_json::from_value::<DataPlaneRoom>(
                msg.get("room").cloned().unwrap_or(Value::Null),
            ) else {
                return;
            };
            let have_version = msg
                .get("haveVersion")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let room_lock = hub.room_push_lock(workspace_id, &room);
            let join_guard = room_lock.lock().await;
            let sync_port = Arc::clone(&hub.sync_port);
            let ws_owned = WorkspaceId(workspace_id.to_string());
            let room_owned = room.clone();
            let export_res = tokio::task::spawn_blocking(move || {
                sync_port.export_room_delta(&ws_owned, &room_owned, have_version.as_deref())
            })
            .await;

            match export_res {
                Ok(Ok(sync_res)) => {
                    let room_val = serde_json::to_value(&room).unwrap_or(Value::Null);
                    let mut joined = build_data_plane_envelope(
                        "joined",
                        workspace_id,
                        peer_id,
                        &room_val,
                        Some(request_id),
                        sync_res.server_version.as_deref(),
                    );
                    let bare_joined_too_large =
                        serde_json::to_string(&Value::Object(joined.clone()))
                            .map(|s| s.len() + 1 > hub.limits.max_frame_bytes)
                            .unwrap_or(true);
                    if bare_joined_too_large {
                        send_room_error(
                            tx,
                            workspace_id,
                            peer_id,
                            Some(request_id),
                            &room_val,
                            LOCAL_LORO_DATA_PLANE_PAYLOAD_TOO_LARGE,
                            "Room join reply exceeds local data-plane frame budget",
                            true,
                        );
                        send_room_status(
                            tx,
                            workspace_id,
                            peer_id,
                            &room_val,
                            "error",
                            OutboundClass::Control,
                        );
                        return;
                    }
                    let is_doc_room = matches!(room, DataPlaneRoom::Doc { .. });
                    let upd_envelope = build_data_plane_envelope(
                        "update",
                        workspace_id,
                        peer_id,
                        &room_val,
                        if is_doc_room { None } else { Some(request_id) },
                        if is_doc_room {
                            sync_res.server_version.as_deref()
                        } else {
                            None
                        },
                    );
                    let joined_payload_budget = compute_payload_budget(&hub.limits, &joined);
                    let update_payload_budget = compute_payload_budget(&hub.limits, &upd_envelope);
                    let payloads = match sync_res.payload {
                        Some(delta) => {
                            match encode_delta_payloads(hub, delta, update_payload_budget) {
                                Ok(list) => list,
                                Err(code) => {
                                    send_room_error(
                                        tx,
                                        workspace_id,
                                        peer_id,
                                        Some(request_id),
                                        &room_val,
                                        code,
                                        "Room payload exceeds local data-plane frame budget",
                                        true,
                                    );
                                    send_room_status(
                                        tx,
                                        workspace_id,
                                        peer_id,
                                        &room_val,
                                        "error",
                                        OutboundClass::Control,
                                    );
                                    return;
                                }
                            }
                        }
                        None => Vec::new(),
                    };
                    let mut extra_updates = Vec::new();
                    let fits_in_joined = payloads.len() == 1
                        && payloads[0].get("kind").and_then(Value::as_str)
                            != Some("doc-update-chunk")
                        && serde_json::to_string(&payloads[0])
                            .map(|s| s.len() <= joined_payload_budget)
                            .unwrap_or(false);
                    if fits_in_joined {
                        joined.insert("payload".to_string(), payloads[0].clone());
                    } else if !payloads.is_empty() {
                        if !is_doc_room {
                            joined.insert("catchUpChunks".to_string(), Value::from(payloads.len()));
                            let joined_too_large =
                                serde_json::to_string(&Value::Object(joined.clone()))
                                    .map(|s| s.len() + 1 > hub.limits.max_frame_bytes)
                                    .unwrap_or(true);
                            if joined_too_large {
                                send_room_error(
                                    tx,
                                    workspace_id,
                                    peer_id,
                                    Some(request_id),
                                    &room_val,
                                    LOCAL_LORO_DATA_PLANE_PAYLOAD_TOO_LARGE,
                                    "Room join reply exceeds local data-plane frame budget",
                                    true,
                                );
                                send_room_status(
                                    tx,
                                    workspace_id,
                                    peer_id,
                                    &room_val,
                                    "error",
                                    OutboundClass::Control,
                                );
                                return;
                            }
                        }
                        extra_updates = payloads;
                    }
                    let became_observed = hub.subscribe(
                        conn_id,
                        workspace_id,
                        peer_id,
                        &room,
                        sync_res.server_version.clone(),
                        tx.clone(),
                    );
                    if send_json_with_class(tx, &Value::Object(joined), OutboundClass::OrderedRoom)
                        .is_disconnected()
                    {
                        hub.unregister_connection(conn_id);
                        return;
                    }
                    let last_extra_idx = extra_updates.len().saturating_sub(1);
                    for (idx, extra) in extra_updates.into_iter().enumerate() {
                        let mut upd = build_data_plane_envelope(
                            "update",
                            workspace_id,
                            peer_id,
                            &room_val,
                            if is_doc_room { None } else { Some(request_id) },
                            if is_doc_room && idx == last_extra_idx {
                                sync_res.server_version.as_deref()
                            } else {
                                None
                            },
                        );
                        upd.insert("payload".to_string(), extra);
                        match send_json_with_class(
                            tx,
                            &Value::Object(upd),
                            OutboundClass::OrderedRoom,
                        ) {
                            SendOutcome::Enqueued => {}
                            SendOutcome::FrameTooLarge => {
                                send_room_error(
                                    tx,
                                    workspace_id,
                                    peer_id,
                                    Some(request_id),
                                    &room_val,
                                    LOCAL_LORO_DATA_PLANE_PAYLOAD_TOO_LARGE,
                                    "Outbound catch-up frame exceeded local data-plane budget",
                                    true,
                                );
                                send_room_status(
                                    tx,
                                    workspace_id,
                                    peer_id,
                                    &room_val,
                                    "error",
                                    OutboundClass::Control,
                                );
                                hub.leave(conn_id, workspace_id, peer_id, &room);
                                return;
                            }
                            SendOutcome::SlowConsumerDisconnected | SendOutcome::AlreadyClosed => {
                                hub.unregister_connection(conn_id);
                                return;
                            }
                        }
                    }
                    send_room_status(
                        tx,
                        workspace_id,
                        peer_id,
                        &room_val,
                        "joined",
                        OutboundClass::OrderedRoom,
                    );
                    drop(join_guard);
                    if became_observed {
                        hub.fire_observer_changed(workspace_id, &room, true);
                    }
                    if matches!(room, DataPlaneRoom::Meta) {
                        hub.fire_room_changed(workspace_id, &room);
                    }
                }
                Ok(Err(err)) => {
                    let room_val = serde_json::to_value(&room).unwrap_or(Value::Null);
                    send_room_error(
                        tx,
                        workspace_id,
                        peer_id,
                        Some(request_id),
                        &room_val,
                        "room_join_failed",
                        &err.message,
                        false,
                    );
                }
                Err(err) => {
                    let room_val = serde_json::to_value(&room).unwrap_or(Value::Null);
                    send_room_error(
                        tx,
                        workspace_id,
                        peer_id,
                        Some(request_id),
                        &room_val,
                        "internal_error",
                        &err.to_string(),
                        false,
                    );
                }
            }
        }
        "update" => {
            let Some(workspace_id) = msg.get("workspaceId").and_then(Value::as_str) else {
                return;
            };
            let Some(peer_id) = msg.get("peerId").and_then(Value::as_str) else {
                return;
            };
            let Ok(room) = serde_json::from_value::<DataPlaneRoom>(
                msg.get("room").cloned().unwrap_or(Value::Null),
            ) else {
                return;
            };
            let Some(payload_val) = msg.get("payload") else {
                return;
            };
            let payload_kind = payload_val
                .get("kind")
                .and_then(Value::as_str)
                .unwrap_or("");
            let room_val = serde_json::to_value(&room).unwrap_or(Value::Null);
            let key = (workspace_id.to_string(), peer_id.to_string(), room.clone());
            let delta = match payload_kind {
                "doc-update" => {
                    let Some(b64) = payload_val.get("dataBase64").and_then(Value::as_str) else {
                        return;
                    };
                    assemblies.remove(&key);
                    if b64.len() > hub.limits.max_payload_bytes {
                        send_room_error(
                            tx,
                            workspace_id,
                            peer_id,
                            None,
                            &room_val,
                            LOCAL_LORO_DATA_PLANE_PAYLOAD_TOO_LARGE,
                            "Doc update payload exceeded local data-plane budget",
                            true,
                        );
                        return;
                    }
                    DataPlaneDelta::DocUpdate {
                        data_base64: b64.to_string(),
                    }
                }
                "doc-update-chunk" => {
                    let Some(transfer_id) = payload_val.get("transferId").and_then(Value::as_str)
                    else {
                        return;
                    };
                    let Some(chunk_index) = payload_val.get("chunkIndex").and_then(Value::as_u64)
                    else {
                        return;
                    };
                    let Some(chunk_count) = payload_val.get("chunkCount").and_then(Value::as_u64)
                    else {
                        return;
                    };
                    let Some(data_base64) = payload_val.get("dataBase64").and_then(Value::as_str)
                    else {
                        return;
                    };
                    let Ok(count) = usize::try_from(chunk_count) else {
                        assemblies.remove(&key);
                        send_room_error(
                            tx,
                            workspace_id,
                            peer_id,
                            None,
                            &room_val,
                            LOCAL_LORO_DATA_PLANE_PAYLOAD_TOO_LARGE,
                            "doc-update-chunk count exceeds addressable limit",
                            true,
                        );
                        return;
                    };
                    let Ok(idx) = usize::try_from(chunk_index) else {
                        assemblies.remove(&key);
                        send_room_error(
                            tx,
                            workspace_id,
                            peer_id,
                            None,
                            &room_val,
                            "invalid_chunk",
                            "doc-update-chunk index exceeds addressable limit",
                            false,
                        );
                        return;
                    };
                    if count == 0 || idx >= count || data_base64.is_empty() {
                        assemblies.remove(&key);
                        send_room_error(
                            tx,
                            workspace_id,
                            peer_id,
                            None,
                            &room_val,
                            "invalid_chunk",
                            "Invalid doc-update-chunk index or empty chunk payload",
                            false,
                        );
                        return;
                    }
                    if data_base64.len() > hub.limits.max_payload_bytes {
                        assemblies.remove(&key);
                        send_room_error(
                            tx,
                            workspace_id,
                            peer_id,
                            None,
                            &room_val,
                            LOCAL_LORO_DATA_PLANE_PAYLOAD_TOO_LARGE,
                            "Single doc-update-chunk exceeded payload budget",
                            true,
                        );
                        return;
                    }
                    if count > hub.limits.max_chunk_count {
                        assemblies.remove(&key);
                        send_room_error(
                            tx,
                            workspace_id,
                            peer_id,
                            None,
                            &room_val,
                            LOCAL_LORO_DATA_PLANE_PAYLOAD_TOO_LARGE,
                            "doc-update-chunk count exceeded maximum transfer chunks",
                            true,
                        );
                        return;
                    }
                    if !assemblies.contains_key(&key)
                        && assemblies.len() >= hub.limits.max_chunk_assemblies_per_conn
                    {
                        send_room_error(
                            tx,
                            workspace_id,
                            peer_id,
                            None,
                            &room_val,
                            LOCAL_LORO_DATA_PLANE_PAYLOAD_TOO_LARGE,
                            "Too many concurrent chunked transfers on connection",
                            true,
                        );
                        return;
                    }
                    let entry = assemblies.entry(key.clone()).or_default();
                    if entry.transfer_id != transfer_id || entry.chunk_count != count {
                        entry.transfer_id = transfer_id.to_string();
                        entry.chunk_count = count;
                        entry.total_bytes = 0;
                        entry.parts.clear();
                    }
                    let prev_len = entry.parts.get(&idx).map_or(0, String::len);
                    let next_total = entry
                        .total_bytes
                        .saturating_sub(prev_len)
                        .saturating_add(data_base64.len());
                    if next_total > hub.limits.max_assembled_bytes {
                        assemblies.remove(&key);
                        send_room_error(
                            tx,
                            workspace_id,
                            peer_id,
                            None,
                            &room_val,
                            LOCAL_LORO_DATA_PLANE_PAYLOAD_TOO_LARGE,
                            "Reassembled doc-update-chunk transfer exceeded byte budget",
                            true,
                        );
                        return;
                    }
                    entry.total_bytes = next_total;
                    entry.parts.insert(idx, data_base64.to_string());
                    if entry.parts.len() < count {
                        return;
                    }
                    let mut combined = String::with_capacity(entry.total_bytes);
                    for i in 0..count {
                        let Some(part) = entry.parts.get(&i) else {
                            assemblies.remove(&key);
                            return;
                        };
                        combined.push_str(part);
                    }
                    assemblies.remove(&key);
                    DataPlaneDelta::DocUpdate {
                        data_base64: combined,
                    }
                }
                "flock-json" => {
                    let Some(bundle) = payload_val.get("bundle").cloned() else {
                        return;
                    };
                    if serde_json::to_string(&bundle).map_or(usize::MAX, |s| s.len())
                        > hub.limits.max_payload_bytes
                    {
                        send_room_error(
                            tx,
                            workspace_id,
                            peer_id,
                            None,
                            &room_val,
                            LOCAL_LORO_DATA_PLANE_PAYLOAD_TOO_LARGE,
                            "Flock JSON payload exceeded local data-plane budget",
                            true,
                        );
                        return;
                    }
                    DataPlaneDelta::FlockJson { bundle }
                }
                "flock-binary" => {
                    let Some(b64) = payload_val.get("dataBase64").and_then(Value::as_str) else {
                        return;
                    };
                    if b64.len() > hub.limits.max_payload_bytes {
                        send_room_error(
                            tx,
                            workspace_id,
                            peer_id,
                            None,
                            &room_val,
                            LOCAL_LORO_DATA_PLANE_PAYLOAD_TOO_LARGE,
                            "Flock binary payload exceeded local data-plane budget",
                            true,
                        );
                        return;
                    }
                    DataPlaneDelta::FlockBinary {
                        data_base64: b64.to_string(),
                    }
                }
                _ => return,
            };

            let sender_have_version = msg
                .get("haveVersion")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let sync_port = Arc::clone(&hub.sync_port);
            let ws_owned = WorkspaceId(workspace_id.to_string());
            let room_owned = room.clone();
            let import_res = tokio::task::spawn_blocking(move || {
                sync_port.import_room_delta(&ws_owned, &room_owned, delta)
            })
            .await;

            let new_version = match import_res {
                Ok(Ok(v)) => v,
                Ok(Err(err)) => {
                    send_room_error(
                        tx,
                        workspace_id,
                        peer_id,
                        None,
                        &room_val,
                        "import_failed",
                        &err.message,
                        false,
                    );
                    return;
                }
                Err(_) => return,
            };

            if matches!(room, DataPlaneRoom::Doc { .. }) {
                hub.update_peer_version(conn_id, workspace_id, peer_id, &room, sender_have_version);
            } else {
                hub.update_peer_version(conn_id, workspace_id, peer_id, &room, new_version);
            }
            hub.fire_room_changed(workspace_id, &room);

            let room_lock = hub.room_push_lock(workspace_id, &room);
            let _push_guard = room_lock.lock().await;
            let targets = if matches!(room, DataPlaneRoom::Doc { .. }) {
                hub.all_subscribers(workspace_id, &room)
            } else {
                hub.other_subscribers(workspace_id, &room, peer_id)
            };
            let mut dead_conns = BTreeSet::new();
            for sub in targets {
                if dead_conns.contains(&sub.conn_id) {
                    continue;
                }
                let sync_port = Arc::clone(&hub.sync_port);
                let ws_owned = WorkspaceId(workspace_id.to_string());
                let room_owned = room.clone();
                let last_ver = sub.last_sent_version.clone();
                let exp = tokio::task::spawn_blocking(move || {
                    sync_port.export_room_delta(&ws_owned, &room_owned, last_ver.as_deref())
                })
                .await;
                if let Ok(Ok(res)) = exp {
                    hub.update_peer_version(
                        sub.conn_id,
                        workspace_id,
                        &sub.peer_id,
                        &room,
                        res.server_version.clone(),
                    );
                    if let Some(delta) = res.payload {
                        let upd_envelope = build_data_plane_envelope(
                            "update",
                            workspace_id,
                            &sub.peer_id,
                            &room_val,
                            None,
                            res.server_version.as_deref(),
                        );
                        let payload_budget = compute_payload_budget(&hub.limits, &upd_envelope);
                        match encode_delta_payloads(hub, delta, payload_budget) {
                            Ok(payloads) => {
                                for (idx, pl) in payloads.into_iter().enumerate() {
                                    let mut upd = build_data_plane_envelope(
                                        "update",
                                        workspace_id,
                                        &sub.peer_id,
                                        &room_val,
                                        None,
                                        if idx == 0 {
                                            res.server_version.as_deref()
                                        } else {
                                            None
                                        },
                                    );
                                    upd.insert("payload".to_string(), pl);
                                    match send_json_with_class(
                                        &sub.tx,
                                        &Value::Object(upd),
                                        OutboundClass::OrderedRoom,
                                    ) {
                                        SendOutcome::Enqueued => {}
                                        SendOutcome::FrameTooLarge => {
                                            send_room_error(
                                                &sub.tx,
                                                workspace_id,
                                                &sub.peer_id,
                                                None,
                                                &room_val,
                                                LOCAL_LORO_DATA_PLANE_PAYLOAD_TOO_LARGE,
                                                "Outbound data-plane update exceeded frame budget",
                                                true,
                                            );
                                            send_room_status(
                                                &sub.tx,
                                                workspace_id,
                                                &sub.peer_id,
                                                &room_val,
                                                "error",
                                                OutboundClass::Control,
                                            );
                                            hub.leave(
                                                sub.conn_id,
                                                workspace_id,
                                                &sub.peer_id,
                                                &room,
                                            );
                                            break;
                                        }
                                        SendOutcome::SlowConsumerDisconnected
                                        | SendOutcome::AlreadyClosed => {
                                            dead_conns.insert(sub.conn_id);
                                            break;
                                        }
                                    }
                                }
                            }
                            Err(code) => {
                                send_room_error(
                                    &sub.tx,
                                    workspace_id,
                                    &sub.peer_id,
                                    None,
                                    &room_val,
                                    code,
                                    "Room delta exceeds local data-plane frame budget",
                                    true,
                                );
                                send_room_status(
                                    &sub.tx,
                                    workspace_id,
                                    &sub.peer_id,
                                    &room_val,
                                    "error",
                                    OutboundClass::Control,
                                );
                                hub.leave(sub.conn_id, workspace_id, &sub.peer_id, &room);
                            }
                        }
                    }
                }
            }
            for dead_id in dead_conns {
                hub.unregister_connection(dead_id);
            }
        }
        "leave" => {
            if let (Some(workspace_id), Some(peer_id)) = (
                msg.get("workspaceId").and_then(Value::as_str),
                msg.get("peerId").and_then(Value::as_str),
            ) && let Ok(room) = serde_json::from_value::<DataPlaneRoom>(
                msg.get("room").cloned().unwrap_or(Value::Null),
            ) {
                assemblies.remove(&(workspace_id.to_string(), peer_id.to_string(), room.clone()));
                hub.leave(conn_id, workspace_id, peer_id, &room);
            }
        }
        "detach" => {
            if let (Some(workspace_id), Some(peer_id)) = (
                msg.get("workspaceId").and_then(Value::as_str),
                msg.get("peerId").and_then(Value::as_str),
            ) {
                assemblies.retain(|(ws, p, _), _| !(ws == workspace_id && p == peer_id));
                hub.detach(conn_id, workspace_id, peer_id);
            }
        }
        "machine-monitor" => {
            if let (Some(workspace_id), Some(data_b64)) = (
                msg.get("workspaceId").and_then(Value::as_str),
                msg.get("dataBase64").and_then(Value::as_str),
            ) {
                if data_b64.len() > hub.limits.max_payload_bytes {
                    tx.send_serialized(
                        &DataPlaneErrorFrame {
                            kind: "error",
                            protocol_version: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
                            workspace_id: Some(workspace_id),
                            peer_id: None,
                            request_id: None,
                            room: None,
                            code: LOCAL_LORO_DATA_PLANE_PAYLOAD_TOO_LARGE,
                            message: "Machine monitor payload exceeded local data-plane budget",
                            terminal: None,
                        },
                        OutboundClass::Control,
                    );
                    return;
                }
                let frame = json!({
                    "type": "machine-monitor",
                    "protocolVersion": LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
                    "workspaceId": workspace_id,
                    "dataBase64": data_b64,
                });
                if let Ok(mut line) = serde_json::to_string(&frame) {
                    line.push('\n');
                    hub.broadcast_raw(&line);
                }
                let plane = hub.machine_monitor.lock().clone();
                if let Some(plane) = plane {
                    plane.handle_incoming(workspace_id, data_b64);
                }
            }
        }
        _ => {
            send_json_with_class(
                tx,
                &json!({
                    "type": "error",
                    "protocolVersion": LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
                    "code": "invalid_message",
                    "message": format!("Unsupported data-plane message type '{msg_type}'"),
                }),
                OutboundClass::Control,
            );
        }
    }
}

/// Connects a Windows Named Pipe client stream to the local Loro data-plane server.
#[cfg(windows)]
pub async fn connect_local_loro_data_plane_pipe(
    pipe_name: &str,
) -> io::Result<tokio::net::windows::named_pipe::NamedPipeClient> {
    crate::named_pipe::connect_named_pipe_client(pipe_name).await
}

fn spawn_data_plane_connection<S>(
    stream: S,
    conn_id: u64,
    hub: Arc<DataPlaneHub>,
    expected_token: String,
    conn_cancel: CancellationToken,
    conn_tracker: &TaskTracker,
) where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let writer_tracker = conn_tracker.clone();
    drop(conn_tracker.spawn(async move {
        let (read_half, mut write_half) = tokio::io::split(stream);
        let mut reader = BufReader::new(read_half);

        let auth_line = match tokio::time::timeout(
            HANDSHAKE_TIMEOUT,
            read_bounded_line(&mut reader, HANDSHAKE_MAX_BYTES),
        )
        .await
        {
            Ok(Ok(Some(Ok(line)))) => line,
            _ => return,
        };
        let Ok(hello) = serde_json::from_str::<Value>(&auth_line) else {
            return;
        };
        let hello_type = hello.get("type").and_then(Value::as_str);
        let supplied_token = hello.get("token").and_then(Value::as_str).unwrap_or("");
        if hello_type != Some("authenticate")
            || !crate::mcp_http::timing_safe_token_equal(supplied_token, &expected_token)
        {
            return;
        }
        if write_half
            .write_all(b"{\"type\":\"authenticated\"}\n")
            .await
            .is_err()
        {
            return;
        }

        let tx = ConnectionSender::new(conn_id, hub.limits, conn_cancel.clone());
        hub.register_connection(conn_id, tx.clone());

        let writer_cancel = conn_cancel.clone();
        let writer_sender = tx.clone();
        let writer_task = writer_tracker.spawn(async move {
            loop {
                let next_line = loop {
                    if writer_cancel.is_cancelled() {
                        break None;
                    }
                    let notified = writer_sender.notify.notified();
                    if let Some(line) = writer_sender.pop_next() {
                        break Some(line);
                    }
                    if writer_sender.is_closed() {
                        break None;
                    }
                    tokio::select! {
                        biased;
                        _ = writer_cancel.cancelled() => break None,
                        _ = notified => {}
                    }
                };
                let Some(line) = next_line else {
                    break;
                };
                let write_res = tokio::select! {
                    biased;
                    _ = writer_cancel.cancelled() => break,
                    res = write_half.write_all(line.as_bytes()) => res,
                };
                if write_res.is_err() {
                    break;
                }
            }
            writer_sender.close();
            writer_cancel.cancel();
        });

        let mut assemblies = BTreeMap::new();
        let max_frame_bytes = hub.limits.max_frame_bytes;
        loop {
            let next = tokio::select! {
                _ = conn_cancel.cancelled() => None,
                res = tokio::time::timeout(
                    IDLE_TIMEOUT,
                    read_bounded_line(&mut reader, max_frame_bytes),
                ) => match res {
                    Ok(Ok(Some(item))) => Some(item),
                    _ => None,
                }
            };
            let Some(item) = next else {
                break;
            };
            match item {
                Ok(line) => {
                    handle_client_line(&hub, conn_id, &tx, &mut assemblies, &line).await;
                }
                Err(()) => {
                    tx.send_serialized(
                        &DataPlaneErrorFrame {
                            kind: "error",
                            protocol_version: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
                            workspace_id: None,
                            peer_id: None,
                            request_id: None,
                            room: None,
                            code: LOCAL_LORO_DATA_PLANE_PAYLOAD_TOO_LARGE,
                            message: "Loro data-plane frame exceeded buffer limit; frame dropped",
                            terminal: None,
                        },
                        OutboundClass::Control,
                    );
                }
            }
        }

        conn_cancel.cancel();
        hub.unregister_connection(conn_id);
        tx.close();
        writer_task
            .await
            .log_debug_if_err("data_plane.writer_task_join");
    }));
}

pub async fn start_local_loro_data_plane_server(
    data_dir: &Path,
    namespace: &str,
    token: String,
    sync_port: Arc<dyn DataPlaneSyncPort>,
    shutdown: CancellationToken,
) -> PortResult<(PathBuf, tokio::task::JoinHandle<()>)> {
    start_local_loro_data_plane_server_with_machine(
        data_dir, namespace, token, sync_port, None, shutdown,
    )
    .await
}

pub async fn start_local_loro_data_plane_server_with_machine(
    data_dir: &Path,
    namespace: &str,
    token: String,
    sync_port: Arc<dyn DataPlaneSyncPort>,
    local_machine: Option<LocalMachineDataPlaneConfig>,
    shutdown: CancellationToken,
) -> PortResult<(PathBuf, tokio::task::JoinHandle<()>)> {
    let (path, _broadcaster, handle) = start_local_loro_data_plane_server_with_broadcaster(
        data_dir,
        namespace,
        token,
        sync_port,
        local_machine,
        shutdown,
    )
    .await?;
    Ok((path, handle))
}

pub async fn start_local_loro_data_plane_server_with_broadcaster(
    data_dir: &Path,
    namespace: &str,
    token: String,
    sync_port: Arc<dyn DataPlaneSyncPort>,
    local_machine: Option<LocalMachineDataPlaneConfig>,
    shutdown: CancellationToken,
) -> PortResult<(PathBuf, DataPlaneBroadcaster, tokio::task::JoinHandle<()>)> {
    start_local_loro_data_plane_server_with_limits(
        data_dir,
        namespace,
        token,
        sync_port,
        local_machine,
        DataPlaneLimits::default(),
        shutdown,
    )
    .await
}

pub(crate) async fn start_local_loro_data_plane_server_with_limits(
    data_dir: &Path,
    namespace: &str,
    token: String,
    sync_port: Arc<dyn DataPlaneSyncPort>,
    local_machine: Option<LocalMachineDataPlaneConfig>,
    limits: DataPlaneLimits,
    shutdown: CancellationToken,
) -> PortResult<(PathBuf, DataPlaneBroadcaster, tokio::task::JoinHandle<()>)> {
    let socket_path = resolve_data_plane_socket_path(data_dir, namespace).map_err(|e| {
        PortError::from_source(PortErrorKind::Unavailable, "resolve data_plane endpoint", e)
    })?;

    #[cfg(unix)]
    let (listener, owner_uid) = {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        use tokio::net::UnixListener;

        if let Some(parent) = socket_path.parent() {
            crate::ipc::ensure_private_dir_entry(parent).map_err(|e| {
                PortError::from_source(PortErrorKind::Unavailable, "ensure data_plane dir 0700", e)
            })?;
        }
        fs::remove_file(&socket_path).log_trace_if_err("data_plane.rm_stale_socket");
        let listener = UnixListener::bind(&socket_path).map_err(|e| {
            PortError::from_source(PortErrorKind::Unavailable, "bind data_plane UDS", e)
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
                    format!("stat bound data_plane UDS {}", socket_path.display()),
                    e,
                )
            })?
            .uid();
        (listener, owner_uid)
    };

    #[cfg(windows)]
    let mut pipe_listener = {
        let pipe_name = socket_path.to_string_lossy().into_owned();
        crate::named_pipe::NamedPipeListener::bind(&pipe_name).map_err(|e| {
            PortError::from_source(PortErrorKind::Unavailable, "bind data_plane named pipe", e)
        })?
    };

    #[cfg(all(not(unix), not(windows)))]
    {
        drop((
            token,
            sync_port,
            local_machine,
            limits,
            shutdown,
            socket_path,
        ));
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "local Loro data-plane server is unsupported on this platform",
        ));
    }

    #[cfg(any(unix, windows))]
    {
        let defer_initial_reg = local_machine
            .as_ref()
            .is_some_and(|cfg| cfg.defer_initial_registration);
        let initial_workspaces: Vec<String> = local_machine
            .as_ref()
            .map(|cfg| cfg.workspace_owners.keys().cloned().collect())
            .unwrap_or_default();
        let conn_tracker = TaskTracker::new();
        let hub = DataPlaneHub::new(
            sync_port,
            local_machine,
            limits,
            shutdown.clone(),
            &conn_tracker,
        );
        let broadcaster = DataPlaneBroadcaster {
            hub: Arc::clone(&hub),
        };
        if !defer_initial_reg {
            for ws in &initial_workspaces {
                hub.ensure_workspace_registered(ws).await;
            }
        }

        let conn_seq = Arc::new(AtomicU64::new(1));
        #[cfg(unix)]
        let sock_for_cleanup = socket_path.clone();

        let heartbeat_hub = Arc::clone(&hub);
        let heartbeat_shutdown = shutdown.clone();
        let heartbeat_task = conn_tracker.spawn(async move {
            let mut ticker = tokio::time::interval(PRESENCE_HEARTBEAT_INTERVAL);
            ticker.tick().await;
            loop {
                tokio::select! {
                    _ = heartbeat_shutdown.cancelled() => break,
                    _ = ticker.tick() => {
                        heartbeat_hub.broadcast_presence_heartbeat();
                    }
                }
            }
        });

        let handle = tokio::spawn(async move {
            #[cfg(unix)]
            loop {
                tokio::select! {
                    _ = shutdown.cancelled() => break,
                    accepted = listener.accept() => {
                        let Ok((stream, _)) = accepted else { break; };
                        match stream.peer_cred() {
                            Ok(cred) if cred.uid() == owner_uid => {}
                            Ok(cred) => {
                                lody_telemetry::tracing::warn!(
                                    peer_uid = cred.uid(),
                                    owner_uid,
                                    "rejected data_plane UDS connection from foreign UID"
                                );
                                continue;
                            }
                            Err(err) => {
                                lody_telemetry::tracing::debug!(
                                    error = %err,
                                    "data_plane peer_cred failed; closing connection"
                                );
                                continue;
                            }
                        }
                        let conn_id = conn_seq.fetch_add(1, Ordering::Relaxed);
                        spawn_data_plane_connection(
                            stream,
                            conn_id,
                            Arc::clone(&hub),
                            token.clone(),
                            shutdown.child_token(),
                            &conn_tracker,
                        );
                    }
                }
            }
            #[cfg(windows)]
            loop {
                tokio::select! {
                    _ = shutdown.cancelled() => break,
                    accepted = pipe_listener.accept_stream() => {
                        let Ok(stream) = accepted else { break; };
                        let conn_id = conn_seq.fetch_add(1, Ordering::Relaxed);
                        spawn_data_plane_connection(
                            stream,
                            conn_id,
                            Arc::clone(&hub),
                            token.clone(),
                            shutdown.child_token(),
                            &conn_tracker,
                        );
                    }
                }
            }
            heartbeat_task
                .await
                .log_debug_if_err("data_plane.heartbeat_task_join");
            conn_tracker.close();
            drop(tokio::time::timeout(Duration::from_secs(2), conn_tracker.wait()).await);
            #[cfg(unix)]
            fs::remove_file(&sock_for_cleanup).log_trace_if_err("data_plane.rm_socket_on_shutdown");
        });

        Ok((socket_path, broadcaster, handle))
    }
}

#[cfg(test)]
#[cfg(any(unix, windows))]
#[path = "../tests/support/data_plane_tests.rs"]
mod remote_catalog_tests;
