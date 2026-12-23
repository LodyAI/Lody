use crate::DaemonRuntime;
use crate::tonbo_hold::TonboHoldManager;
use lody_ports::{
    BackendPort, ClockPort, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort, LocalProjectId,
    MachineAccessCheck, MachineAccessDecision, MachineId, ManagedArtifactSource, PortError,
    PortErrorKind, PortResult, PreviewCandidateRecord, SessionId, UserId, VerifiedPrincipal,
    WorkspaceId,
};
use lody_telemetry::ResultObserveExt as _;
use parking_lot::{Condvar, Mutex, RwLock};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    io::{BufRead, BufReader, Read, Write},
    net::IpAddr,
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, ExitStatus, Stdio},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc,
    },
    time::Duration,
};

const STDERR_TAIL_MAX_BYTES: usize = 4096;
const CREATE_CALL_TIMEOUT: Duration = Duration::from_secs(500);
const DEFAULT_CALL_TIMEOUT: Duration = Duration::from_secs(120);
const LOOPBACK_PROBE_TIMEOUT: Duration = Duration::from_secs(2);
const SHUTDOWN_DRAIN_TIMEOUT: Duration = Duration::from_secs(5);

enum WorkerCallOutcome {
    Ok(Value),
    Err(PortError),
    WorkerIdleExited,
}

type Pending = Arc<Mutex<BTreeMap<u64, mpsc::Sender<WorkerCallOutcome>>>>;
type DeviceTunnelCallbacks = Arc<Mutex<BTreeMap<String, Box<dyn FnOnce() + Send>>>>;
type BeforeLaunchHook = Arc<dyn Fn() -> PortResult<()> + Send + Sync>;

struct PendingCandidateJob {
    generation: u64,
    workspace_id: WorkspaceId,
    session_id: SessionId,
    frame: Value,
    candidate_payload: Value,
}

#[derive(Default)]
struct PendingCandidateState {
    generation: u64,
    in_flight: bool,
    next: Option<PendingCandidateJob>,
}

#[derive(Clone)]
pub(super) struct LaunchContext {
    pub(super) project_catalog_data_dir: Option<PathBuf>,
    artifact_source: ManagedArtifactSource,
    data_plane_slot: Arc<RwLock<Option<Arc<dyn DataPlaneSyncPort>>>>,
    data_plane: Option<Arc<dyn DataPlaneSyncPort>>,
    push_sink_slot: Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>>,
    backend: Option<Arc<dyn BackendPort>>,
    e2ee_gateway: Arc<crate::e2ee_gateway::E2eeRemoteRpcGateway>,
    owned_tokio: Option<Arc<tokio::runtime::Runtime>>,
    machine_id: MachineId,
    clock: Arc<dyn ClockPort>,
    pub(super) tonbo_hold: Arc<TonboHoldManager>,
}

impl LaunchContext {
    pub(super) fn from_runtime(rt: &DaemonRuntime) -> Self {
        Self {
            project_catalog_data_dir: rt.project_catalog_data_dir.clone(),
            artifact_source: rt.deps.artifacts.source().clone(),
            data_plane_slot: Arc::clone(&rt.data_plane_slot),
            data_plane: rt.data_plane.clone(),
            push_sink_slot: Arc::clone(&rt.push_sink_slot),
            backend: rt.deps.backend.clone(),
            e2ee_gateway: Arc::clone(&rt.e2ee_gateway),
            owned_tokio: rt.owned_tokio.clone(),
            machine_id: rt.deps.machine_id.clone(),
            clock: Arc::clone(&rt.deps.clock),
            tonbo_hold: Arc::clone(&rt.tonbo_hold),
        }
    }

    fn resolve_data_plane(&self) -> PortResult<Arc<dyn DataPlaneSyncPort>> {
        self.data_plane_slot
            .read()
            .clone()
            .or_else(|| self.data_plane.clone())
            .ok_or_else(|| unavailable("Web preview data plane unavailable"))
    }
}

#[derive(Default)]
struct WorkerHoldState {
    closed: bool,
    live_sessions: BTreeMap<(String, String), Value>,
    live_endpoints: BTreeMap<(String, String), BTreeSet<String>>,
}

struct WorkerHoldTracker {
    tonbo_hold: Arc<TonboHoldManager>,
    state: Mutex<WorkerHoldState>,
}

impl WorkerHoldTracker {
    fn new(tonbo_hold: Arc<TonboHoldManager>) -> Self {
        Self {
            tonbo_hold,
            state: Mutex::new(WorkerHoldState::default()),
        }
    }

    fn tunnel_hold_id(ws: &str, sid: &str) -> String {
        format!("preview:tunnel:{ws}:{sid}")
    }

    fn endpoint_hold_id(ws: &str, sid: &str, eid: &str) -> String {
        format!("preview:endpoint:{ws}:{sid}:{eid}")
    }

    fn set_tunnel_active(&self, ws: &str, sid: &str, state: &Value) {
        let mut guard = self.state.lock();
        if guard.closed {
            return;
        }
        guard
            .live_sessions
            .insert((ws.to_owned(), sid.to_owned()), state.clone());
        self.tonbo_hold.begin_work(Self::tunnel_hold_id(ws, sid));
    }

    fn clear_tunnel(&self, ws: &str, sid: &str) {
        let mut guard = self.state.lock();
        guard.live_sessions.remove(&(ws.to_owned(), sid.to_owned()));
        self.tonbo_hold.end_work(&Self::tunnel_hold_id(ws, sid));
    }

    fn add_endpoint(&self, ws: &str, sid: &str, eid: &str) {
        let mut guard = self.state.lock();
        if guard.closed {
            return;
        }
        guard
            .live_endpoints
            .entry((ws.to_owned(), sid.to_owned()))
            .or_default()
            .insert(eid.to_owned());
        self.tonbo_hold
            .begin_work(Self::endpoint_hold_id(ws, sid, eid));
    }

    fn remove_endpoint(&self, ws: &str, sid: &str, eid: &str) {
        let mut guard = self.state.lock();
        let key = (ws.to_owned(), sid.to_owned());
        if let Some(eids) = guard.live_endpoints.get_mut(&key) {
            eids.remove(eid);
            if eids.is_empty() {
                guard.live_endpoints.remove(&key);
            }
        }
        self.tonbo_hold
            .end_work(&Self::endpoint_hold_id(ws, sid, eid));
    }

    fn clear_session_endpoints(&self, ws: &str, sid: &str) {
        let mut guard = self.state.lock();
        if let Some(eids) = guard
            .live_endpoints
            .remove(&(ws.to_owned(), sid.to_owned()))
        {
            for eid in eids {
                self.tonbo_hold
                    .end_work(&Self::endpoint_hold_id(ws, sid, &eid));
            }
        }
    }

    fn take_all_for_exit(&self) -> BTreeMap<(String, String), Value> {
        let mut guard = self.state.lock();
        guard.closed = true;
        let lost = std::mem::take(&mut guard.live_sessions);
        for (ws, sid) in lost.keys() {
            self.tonbo_hold.end_work(&Self::tunnel_hold_id(ws, sid));
        }
        let endpoints = std::mem::take(&mut guard.live_endpoints);
        for ((ws, sid), eids) in endpoints {
            for eid in eids {
                self.tonbo_hold
                    .end_work(&Self::endpoint_hold_id(&ws, &sid, &eid));
            }
        }
        lost
    }
}

type ActiveE2eeDevices = Arc<Mutex<BTreeMap<(String, String, String), (String, usize)>>>;

struct ActiveE2eeDeviceGuard {
    map: ActiveE2eeDevices,
    key: (String, String, String),
}

impl Drop for ActiveE2eeDeviceGuard {
    fn drop(&mut self) {
        let mut guard = self.map.lock();
        if let Some((_hex, count)) = guard.get_mut(&self.key) {
            if *count <= 1 {
                guard.remove(&self.key);
            } else {
                *count -= 1;
            }
        }
    }
}

#[derive(Default)]
pub(super) struct Supervisor {
    worker: Mutex<Option<Worker>>,
    serial: AtomicU64,
    shutting_down: AtomicBool,
    script_override: Mutex<Option<(PathBuf, PathBuf)>>,
    extra_worker_env: Mutex<BTreeMap<String, String>>,
    before_launch: Mutex<Option<BeforeLaunchHook>>,
    pending_candidates: Mutex<BTreeMap<(String, String), PendingCandidateState>>,
    active_e2ee_devices: ActiveE2eeDevices,
    device_tunnel_callbacks: DeviceTunnelCallbacks,
}

struct Worker {
    stdin: Arc<Mutex<Option<ChildStdin>>>,
    pending: Pending,
    idle_exited: Arc<AtomicBool>,
    holds: Arc<WorkerHoldTracker>,
    child: Arc<Mutex<Option<Child>>>,
    done: Arc<(Mutex<bool>, Condvar)>,
    reader: std::thread::JoinHandle<()>,
    stderr_thread: std::thread::JoinHandle<()>,
}

fn unavailable(msg: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::Unavailable, msg)
}

fn map_worker_error(err_val: &Value) -> PortError {
    let kind = match err_val["kind"].as_str() {
        Some("invalid_input") => PortErrorKind::InvalidInput,
        Some("forbidden") => PortErrorKind::Forbidden,
        Some("not_found") => PortErrorKind::NotFound,
        Some("timeout") => PortErrorKind::Timeout,
        Some("unavailable") => PortErrorKind::Unavailable,
        Some("capability_unavailable") => PortErrorKind::CapabilityUnavailable,
        _ => PortErrorKind::Internal,
    };
    let message = err_val["message"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Web preview worker request failed")
        .to_owned();
    PortError::new(kind, message)
}

fn append_stderr_tail(tail: &Mutex<String>, chunk: &str) {
    let mut guard = tail.lock();
    guard.push_str(chunk);
    if guard.len() > STDERR_TAIL_MAX_BYTES {
        let mut cut = guard.len() - STDERR_TAIL_MAX_BYTES;
        while cut < guard.len() && !guard.is_char_boundary(cut) {
            cut += 1;
        }
        guard.drain(..cut);
    }
}

fn format_exit_status(status: Option<ExitStatus>) -> String {
    match status {
        Some(st) => match st.code() {
            Some(code) => format!("exit code {code}"),
            None => "terminated by signal".to_string(),
        },
        None => "unknown exit status".to_string(),
    }
}

fn persist_loro_and_notify(
    dp: &Arc<dyn DataPlaneSyncPort>,
    sink: &Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>>,
    ws: &str,
    sid: &str,
    state: &Value,
    summary: &serde_json::Map<String, Value>,
) -> PortResult<()> {
    let id = WorkspaceId(ws.to_owned());
    dp.session_preview(&id, sid, Some(state))?;
    dp.update_loro_session_meta_fields(&id, sid, &summary.clone().into_iter().collect())?;
    if let Some(s) = sink.read().clone() {
        s.notify_room_updated(
            ws,
            DataPlaneRoom::Doc {
                doc_id: format!("session-{sid}"),
            },
        );
        s.notify_room_updated(ws, DataPlaneRoom::Meta);
    }
    Ok(())
}

fn persist_preview_state(
    dp: &Arc<dyn DataPlaneSyncPort>,
    sink: &Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>>,
    holds: &WorkerHoldTracker,
    ws: &str,
    sid: &str,
    state: &Value,
    summary: &serde_json::Map<String, Value>,
) -> PortResult<()> {
    let status = state.pointer("/connection/status").and_then(Value::as_str);
    if !matches!(status, Some("active" | "creating")) {
        // Clear tracking and Tonbo hold unconditionally even if Loro writeback fails.
        holds.clear_tunnel(ws, sid);
        return persist_loro_and_notify(dp, sink, ws, sid, state, summary);
    }
    persist_loro_and_notify(dp, sink, ws, sid, state, summary)?;
    holds.set_tunnel_active(ws, sid, state);
    Ok(())
}

fn mark_runtime_lost_sessions(
    dp: &Arc<dyn DataPlaneSyncPort>,
    sink: &Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>>,
    clock: &Arc<dyn ClockPort>,
    holds: &WorkerHoldTracker,
    persist_lost_state: bool,
) {
    let lost = holds.take_all_for_exit();
    if !persist_lost_state || lost.is_empty() {
        return;
    }
    let now_ms = clock.now_epoch_ms().as_u64();
    for ((ws, sid), mut state) in lost {
        let Some(conn_obj) = state.get_mut("connection").and_then(Value::as_object_mut) else {
            continue;
        };
        conn_obj.insert("status".to_string(), json!("closed"));
        conn_obj.remove("publicUrl");
        conn_obj.remove("error");
        conn_obj.insert("closedReason".to_string(), json!("runtime_lost"));
        conn_obj.insert("updatedAt".to_string(), json!(now_ms));

        let mut summary = serde_json::Map::new();
        summary.insert(
            "previewConnection".to_string(),
            json!({ "status": "closed", "updatedAt": now_ms }),
        );
        let id = WorkspaceId(ws.clone());
        if let Err(err) = dp.session_preview(&id, &sid, Some(&state)) {
            lody_telemetry::tracing::warn!(
                workspace_id = %ws,
                session_id = %sid,
                error = %err,
                "failed to persist runtime_lost preview state"
            );
            continue;
        }
        if let Err(err) =
            dp.update_loro_session_meta_fields(&id, &sid, &summary.into_iter().collect())
        {
            lody_telemetry::tracing::warn!(
                workspace_id = %ws,
                session_id = %sid,
                error = %err,
                "failed to persist runtime_lost preview summary"
            );
        }
        if let Some(s) = sink.read().clone() {
            s.notify_room_updated(
                &ws,
                DataPlaneRoom::Doc {
                    doc_id: format!("session-{sid}"),
                },
            );
            s.notify_room_updated(&ws, DataPlaneRoom::Meta);
        }
    }
}

fn write_host_rpc_response(
    stdin: &Arc<Mutex<Option<ChildStdin>>>,
    id: &str,
    result: Result<Value, String>,
) {
    let frame = match result {
        Ok(res) => json!({ "type": "host-rpc-response", "id": id, "result": res }),
        Err(err) => json!({ "type": "host-rpc-response", "id": id, "error": err }),
    };
    let mut guard = stdin.lock();
    if let Some(pipe) = guard.as_mut()
        && let Err(err) = writeln!(pipe, "{frame}")
    {
        lody_telemetry::tracing::debug!(error = %err, "preview host-rpc response write failed");
    }
}

fn workspace_is_ordinary(
    e2ee_gateway: &crate::e2ee_gateway::E2eeRemoteRpcGateway,
    ws: &str,
) -> bool {
    let trimmed = ws.trim();
    if trimmed.is_empty() {
        return false;
    }
    matches!(
        e2ee_gateway.workspace_security_mode(&WorkspaceId(trimmed.to_owned())),
        Ok(lody_ports::WorkspaceSecurityMode::Plaintext)
    )
}

fn verify_e2ee_preview_access_blocking(
    e2ee_gateway: &crate::e2ee_gateway::E2eeRemoteRpcGateway,
    owned_tokio: Option<&Arc<tokio::runtime::Runtime>>,
    ws: &WorkspaceId,
    device_pubkey_hex: &str,
    account_id: &UserId,
    sid: &SessionId,
    local_project_id: Option<&LocalProjectId>,
) -> PortResult<bool> {
    if let Some(cached) = e2ee_gateway.verify_encrypted_session_preview_access_cached(
        ws,
        device_pubkey_hex,
        account_id,
        sid,
        local_project_id,
    )? {
        return Ok(cached);
    }
    let fut = e2ee_gateway.verify_encrypted_session_preview_access_async(
        ws,
        device_pubkey_hex,
        account_id,
        sid,
        local_project_id,
    );
    if let Ok(handle) = tokio::runtime::Handle::try_current()
        && handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread
    {
        return tokio::task::block_in_place(|| handle.block_on(fut));
    }
    if let Some(rt) = owned_tokio {
        return rt.block_on(fut);
    }
    std::thread::scope(|scope| {
        let joined = scope.spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(|err| {
                    PortError::from_source(PortErrorKind::Internal, "preview tokio runtime", err)
                })?;
            rt.block_on(fut)
        });
        joined.join().unwrap_or_else(|_| {
            Err(PortError::new(
                PortErrorKind::Internal,
                "preview thread panicked",
            ))
        })
    })
}

#[allow(clippy::too_many_arguments)]
fn handle_host_rpc(
    id: String,
    method: String,
    params: Value,
    stdin: Arc<Mutex<Option<ChildStdin>>>,
    dp: Arc<dyn DataPlaneSyncPort>,
    sink: Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>>,
    holds: Arc<WorkerHoldTracker>,
    backend: Option<Arc<dyn BackendPort>>,
    e2ee_gateway: Arc<crate::e2ee_gateway::E2eeRemoteRpcGateway>,
    owned_tokio: Option<Arc<tokio::runtime::Runtime>>,
    active_e2ee_devices: ActiveE2eeDevices,
    machine_id: MachineId,
) {
    let outcome: Result<Value, String> = match method.as_str() {
        "upsert-preview-state" => {
            let (Some(ws), Some(sid), Some(state), Some(summary)) = (
                params["workspaceId"].as_str(),
                params["sessionId"].as_str(),
                params.get("preview"),
                params["summary"].as_object(),
            ) else {
                write_host_rpc_response(&stdin, &id, Err("Invalid preview state payload".into()));
                return;
            };
            persist_preview_state(&dp, &sink, &holds, ws, sid, state, summary)
                .map(|()| json!({ "ok": true }))
                .map_err(|e| e.message)
        }
        "verify-control" => {
            let ws = params["intent"]["workspaceId"].as_str().unwrap_or("");
            if !workspace_is_ordinary(&e2ee_gateway, ws) {
                Err("Remote preview authorization is unavailable.".to_string())
            } else {
                match backend {
                    Some(ref b) => b
                        .control_plane()
                        .verify_session_preview_control(&params)
                        .map_err(|e| e.message),
                    None => Err("Remote preview authorization is unavailable.".to_string()),
                }
            }
        }
        "verify-session-access" => {
            let ws = params["workspaceId"].as_str().unwrap_or("").trim();
            let uid = params["requesterUserId"].as_str().unwrap_or("").trim();
            if ws.is_empty() || uid.is_empty() {
                Ok(json!({
                    "allowed": false,
                    "message": "Missing workspace or requester identity for preview access.",
                }))
            } else if !workspace_is_ordinary(&e2ee_gateway, ws) {
                let sid = params["sessionId"].as_str().unwrap_or("").trim();
                let ws_id = WorkspaceId(ws.to_owned());
                let meta_project_id = (!sid.is_empty())
                    .then(|| dp.read_session_meta_entry(&ws_id, sid).ok().flatten())
                    .flatten()
                    .and_then(|meta| meta.local_project_id.map(LocalProjectId));
                let fallback_project_id = params["localProjectId"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| LocalProjectId(s.to_owned()));
                let local_project_id = meta_project_id.or(fallback_project_id);
                let device_hex = active_e2ee_devices
                    .lock()
                    .get(&(ws.to_owned(), sid.to_owned(), uid.to_owned()))
                    .map(|(hex, _)| hex.clone());
                match device_hex {
                    Some(hex) if !sid.is_empty() => match verify_e2ee_preview_access_blocking(
                        &e2ee_gateway,
                        owned_tokio.as_ref(),
                        &ws_id,
                        &hex,
                        &UserId(uid.to_owned()),
                        &SessionId(sid.to_owned()),
                        local_project_id.as_ref(),
                    ) {
                        Ok(true) => Ok(json!({ "allowed": true })),
                        Ok(false) | Err(_) => Ok(json!({
                            "allowed": false,
                            "message": "You do not have access to this machine or project preview.",
                        })),
                    },
                    _ => Ok(json!({
                        "allowed": false,
                        "message": "Only an authorized member can manage this preview.",
                    })),
                }
            } else if let Some(ref b) = backend {
                let local_project_id = params["localProjectId"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| LocalProjectId(s.to_owned()));
                match b
                    .control_plane()
                    .verify_machine_access(&MachineAccessCheck {
                        workspace_id: WorkspaceId(ws.to_owned()),
                        requester_user_id: UserId(uid.to_owned()),
                        machine_id: Some(machine_id),
                        local_project_id,
                    }) {
                    Ok(MachineAccessDecision::Allowed) => Ok(json!({ "allowed": true })),
                    Ok(MachineAccessDecision::Denied { reason }) => {
                        Ok(json!({ "allowed": false, "message": reason }))
                    }
                    Err(_) => Ok(json!({
                        "allowed": false,
                        "message": "Unable to verify session access for preview.",
                    })),
                }
            } else {
                Ok(json!({
                    "allowed": false,
                    "message": "Authorization control plane is unavailable.",
                }))
            }
        }
        other => Err(format!("Unknown preview host-rpc method: {other}")),
    };
    write_host_rpc_response(&stdin, &id, outcome);
}

fn expected_node_sha() -> Option<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "aarch64") => {
            Some("439e9c438acdf6a6ffe47418da709153d66c4bed812e30a473faacb107dd2791")
        }
        ("linux", "x86_64") => {
            Some("5848553868b402d3fabb5b09270649977780a390f832155721025a08b5104455")
        }
        ("macos", "aarch64") => {
            Some("d38bd5e5a2ddce6bbb5ce45e46e208337da4d51fffe611e567fd32073d6439f6")
        }
        ("macos", "x86_64") => {
            Some("525c9b29bb0263d687de60a4cec0e2a6db876a8eb032369e5795eca71e7c358e")
        }
        ("windows", "aarch64") => {
            Some("a9427139595156ef484e1fb08957676e09d4232368dd1743a2a9f93f3d241b14")
        }
        ("windows", "x86_64") => {
            Some("dcc60d59a0746999f99064a01c020445d54d84228c691cdbf25b49ac3b59150a")
        }
        _ => None,
    }
}

fn has_ready_cached_node(data_dir: &Path) -> bool {
    let Some(sha) = expected_node_sha() else {
        return false;
    };
    let dir = data_dir.join("runtimes").join("node").join(sha);
    let node = dir.join(if cfg!(windows) {
        "node.exe"
    } else {
        "bin/node"
    });
    let npx = node.with_file_name(if cfg!(windows) {
        "node_modules/npm/bin/npx-cli.js"
    } else {
        "../lib/node_modules/npm/bin/npx-cli.js"
    });
    node.is_file() && npx.is_file() && dir.join(".lody-ready").is_file()
}

fn resolve_worker_host_env(data_dir: Option<&Path>) -> PortResult<lody_env::HostEnv> {
    let mut env = match lody_env::HostEnv::from_process() {
        Ok(env) => env,
        Err(err) => {
            let Some(dir) = data_dir else {
                return Err(unavailable(format!(
                    "Web preview host environment unavailable: {err}"
                )));
            };
            let dir_str = dir.to_string_lossy().into_owned();
            lody_env::HostEnv::from_lookup(|k| match k {
                lody_env::keys::LODY_DATA_DIR | lody_env::keys::HOME => Some(dir_str.clone()),
                lody_env::keys::USER => Some("lody".to_string()),
                _ => None,
            })
            .map_err(|e| unavailable(format!("Web preview host environment unavailable: {e}")))?
        }
    };
    if let Some(dir) = data_dir {
        env.data_dir = dir.to_path_buf();
    }
    Ok(env)
}

impl Supervisor {
    pub(super) fn has_worker_override(&self) -> bool {
        self.script_override.lock().is_some()
    }

    #[cfg(any(test, feature = "test-support"))]
    pub(super) fn set_worker_override(&self, node: PathBuf, script: PathBuf) {
        *self.script_override.lock() = Some((node, script));
    }

    #[cfg(any(test, feature = "test-support"))]
    pub(super) fn set_worker_extra_env(&self, env: BTreeMap<String, String>) {
        *self.extra_worker_env.lock() = env;
    }

    #[cfg(any(test, feature = "test-support"))]
    pub(super) fn set_before_launch_hook(&self, hook: BeforeLaunchHook) {
        *self.before_launch.lock() = Some(hook);
    }

    fn can_report_candidate_sync(&self, rt: &DaemonRuntime) -> bool {
        let Some(slot) = self.worker.try_lock() else {
            // Avoid blocking a fast MCP stdio probe behind an active cold runtime install.
            return false;
        };
        if slot
            .as_ref()
            .is_some_and(|w| !w.reader.is_finished() && !w.idle_exited.load(Ordering::SeqCst))
        {
            return true;
        }
        drop(slot);
        if self.before_launch.lock().is_some() {
            return false;
        }
        if self.has_worker_override() || !lody_agent::node_runtime::EMBEDDED {
            return true;
        }
        resolve_worker_host_env(rt.project_catalog_data_dir.as_deref())
            .is_ok_and(|host| has_ready_cached_node(&host.data_dir))
    }

    fn invalidate_pending_candidate(&self, ws: &WorkspaceId, sid: &SessionId) {
        let mut pending = self.pending_candidates.lock();
        if let Some(entry) = pending.get_mut(&(ws.0.clone(), sid.0.clone())) {
            entry.generation = entry.generation.saturating_add(1);
            entry.next = None;
        }
    }

    pub(super) fn shutdown(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        self.pending_candidates.lock().clear();
        let Some(w) = self.worker.lock().take() else {
            return;
        };
        *w.stdin.lock() = None;
        {
            let (lock, cvar) = &*w.done;
            let mut finished = lock.lock();
            if !*finished
                && cvar
                    .wait_for(&mut finished, SHUTDOWN_DRAIN_TIMEOUT)
                    .timed_out()
            {
                lody_telemetry::tracing::warn!(
                    "preview worker did not drain within shutdown budget"
                );
            }
        }
        if !w.reader.is_finished()
            && let Some(mut child) = w.child.lock().take()
        {
            child
                .kill()
                .log_warn_if_err("preview worker kill during shutdown");
        }
        drop(w.reader.join());
        drop(w.stderr_thread.join());
        drop(w.holds.take_all_for_exit());
    }

    fn launch_with_ctx(&self, ctx: &LaunchContext) -> PortResult<Worker> {
        if let Some(hook) = self.before_launch.lock().clone() {
            hook()?;
        }
        let host = resolve_worker_host_env(ctx.project_catalog_data_dir.as_deref())?;
        let (node, script) = if let Some(pair) = self.script_override.lock().clone() {
            pair
        } else if lody_agent::node_runtime::EMBEDDED {
            let root = host.data_dir.join("agent-binaries");
            (
                lody_agent::node_runtime::ensure(
                    &root,
                    &ctx.artifact_source,
                    host.https_proxy.as_deref(),
                )?,
                lody_agent::node_runtime::bundle(&root)?.join("lody-preview-worker.mjs"),
            )
        } else {
            (
                "node".into(),
                std::env::current_exe()
                    .map_err(|e| unavailable(format!("Web preview executable lookup failed: {e}")))?
                    .with_file_name("lody-preview-worker.mjs"),
            )
        };
        let env = host.agent_spawn_env(&node, None);
        let dp = ctx.resolve_data_plane()?;
        let sink = ctx.push_sink_slot.clone();
        let mut child = Command::new(&node)
            .arg(&script)
            .env_clear()
            .envs(env.into_iter().filter(|(k, _)| {
                matches!(
                    k.as_str(),
                    "PATH"
                        | "HOME"
                        | "USERPROFILE"
                        | "SystemRoot"
                        | "WINDIR"
                        | "TMP"
                        | "TEMP"
                        | "TMPDIR"
                        | "LANG"
                        | "SSL_CERT_FILE"
                        | "SSL_CERT_DIR"
                        | "NODE_EXTRA_CA_CERTS"
                        | "HTTP_PROXY"
                        | "HTTPS_PROXY"
                        | "ALL_PROXY"
                        | "NO_PROXY"
                        | "http_proxy"
                        | "https_proxy"
                        | "all_proxy"
                        | "no_proxy"
                )
            }))
            .env(
                lody_env::keys::LODY_DATA_DIR,
                host.data_dir.join("preview-runtime"),
            )
            .envs(self.extra_worker_env.lock().clone())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| unavailable(format!("Web preview worker failed to start: {e}")))?;
        let input = child
            .stdin
            .take()
            .ok_or_else(|| unavailable("Web preview worker stdin unavailable"))?;
        let output = child
            .stdout
            .take()
            .ok_or_else(|| unavailable("Web preview worker stdout unavailable"))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| unavailable("Web preview worker stderr unavailable"))?;

        let stdin_slot = Arc::new(Mutex::new(Some(input)));
        let child_slot = Arc::new(Mutex::new(Some(child)));
        let pending: Pending = Arc::default();
        let idle_exited = Arc::new(AtomicBool::new(false));
        let holds = Arc::new(WorkerHoldTracker::new(Arc::clone(&ctx.tonbo_hold)));
        let stderr_tail = Arc::new(Mutex::new(String::new()));
        let done = Arc::new((Mutex::new(false), Condvar::new()));

        let stderr_tail_reader = Arc::clone(&stderr_tail);
        let stderr_thread = std::thread::spawn(move || {
            let mut reader = BufReader::new(stderr);
            let mut buf = [0u8; 1024];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let text = String::from_utf8_lossy(&buf[..n]);
                        append_stderr_tail(&stderr_tail_reader, &text);
                        for line in text.lines() {
                            let trimmed = line.trim();
                            if !trimmed.is_empty() {
                                lody_telemetry::tracing::warn!(
                                    line = trimmed,
                                    "preview worker stderr"
                                );
                            }
                        }
                    }
                }
            }
        });

        let waiters = Arc::clone(&pending);
        let stdin_for_reader = Arc::clone(&stdin_slot);
        let child_for_reader = Arc::clone(&child_slot);
        let idle_for_reader = Arc::clone(&idle_exited);
        let holds_for_reader = Arc::clone(&holds);
        let stderr_for_reader = Arc::clone(&stderr_tail);
        let done_for_reader = Arc::clone(&done);
        let backend = ctx.backend.clone();
        let e2ee_gateway = Arc::clone(&ctx.e2ee_gateway);
        let owned_tokio = ctx.owned_tokio.clone();
        let active_e2ee_devices = Arc::clone(&self.active_e2ee_devices);
        let device_tunnels = Arc::clone(&self.device_tunnel_callbacks);
        let machine_id = ctx.machine_id.clone();
        let clock = Arc::clone(&ctx.clock);

        let reader = std::thread::spawn(move || {
            for line in BufReader::new(output).lines().map_while(Result::ok) {
                let Ok(mut frame) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                if frame["type"] == "worker-idle-exit" {
                    idle_for_reader.store(true, Ordering::SeqCst);
                    continue;
                }
                if frame["type"] == "device-tunnel-closed" {
                    if let Some(tid) = frame["tunnelId"].as_str()
                        && let Some(cb) = device_tunnels.lock().remove(tid)
                    {
                        cb();
                    }
                    continue;
                }
                if frame["type"] == "host-rpc" {
                    let (Some(req_id), Some(method)) =
                        (frame["id"].as_str(), frame["method"].as_str())
                    else {
                        continue;
                    };
                    let req_id = req_id.to_owned();
                    let method = method.to_owned();
                    let params = frame["params"].take();
                    let stdin_cb = Arc::clone(&stdin_for_reader);
                    let dp_cb = Arc::clone(&dp);
                    let sink_cb = Arc::clone(&sink);
                    let holds_cb = Arc::clone(&holds_for_reader);
                    let backend_cb = backend.clone();
                    let e2ee_cb = Arc::clone(&e2ee_gateway);
                    let ot_cb = owned_tokio.clone();
                    let devices_cb = Arc::clone(&active_e2ee_devices);
                    let mid_cb = machine_id.clone();
                    std::thread::spawn(move || {
                        handle_host_rpc(
                            req_id, method, params, stdin_cb, dp_cb, sink_cb, holds_cb, backend_cb,
                            e2ee_cb, ot_cb, devices_cb, mid_cb,
                        );
                    });
                    continue;
                }
                if let Some(id) = frame["id"].as_u64() {
                    if let Some(sender) = waiters.lock().remove(&id) {
                        let outcome = if frame["result"].is_object() {
                            WorkerCallOutcome::Ok(frame["result"].take())
                        } else if frame["error"].is_object() {
                            WorkerCallOutcome::Err(map_worker_error(&frame["error"]))
                        } else {
                            WorkerCallOutcome::Err(unavailable(
                                "Malformed response from web preview worker",
                            ))
                        };
                        sender
                            .send(outcome)
                            .log_debug_if_err("preview response receiver closed");
                    }
                    continue;
                }
                let (Some(ws), Some(sid), Some(state), Some(summary)) = (
                    frame["workspaceId"].as_str(),
                    frame["sessionId"].as_str(),
                    frame.get("preview"),
                    frame["summary"].as_object(),
                ) else {
                    continue;
                };
                if let Err(err) =
                    persist_preview_state(&dp, &sink, &holds_for_reader, ws, sid, state, summary)
                {
                    lody_telemetry::tracing::warn!(error = %err, "preview document update failed");
                }
            }

            let exit_status = child_for_reader
                .lock()
                .take()
                .and_then(|mut c| c.wait().ok());
            *stdin_for_reader.lock() = None;

            let was_idle = idle_for_reader.load(Ordering::SeqCst);
            let exit_msg = {
                let tail = stderr_for_reader.lock().trim().to_owned();
                let status_str = format_exit_status(exit_status);
                if tail.is_empty() {
                    format!("Web preview worker exited unexpectedly ({status_str})")
                } else {
                    format!("Web preview worker exited unexpectedly ({status_str}): {tail}")
                }
            };
            let drained = std::mem::take(&mut *waiters.lock());
            for (_, sender) in drained {
                let outcome = if was_idle {
                    WorkerCallOutcome::WorkerIdleExited
                } else {
                    WorkerCallOutcome::Err(unavailable(exit_msg.clone()))
                };
                drop(sender.send(outcome));
            }
            for (_, cb) in std::mem::take(&mut *device_tunnels.lock()) {
                cb();
            }
            mark_runtime_lost_sessions(&dp, &sink, &clock, &holds_for_reader, !was_idle);
            let (lock, cvar) = &*done_for_reader;
            *lock.lock() = true;
            cvar.notify_all();
        });

        Ok(Worker {
            stdin: stdin_slot,
            pending,
            idle_exited,
            holds,
            child: child_slot,
            done,
            reader,
            stderr_thread,
        })
    }

    pub(crate) fn register_device_tunnel_closed(
        &self,
        tunnel_id: String,
        cb: Box<dyn FnOnce() + Send>,
    ) {
        self.device_tunnel_callbacks.lock().insert(tunnel_id, cb);
    }

    pub(crate) fn unregister_device_tunnel_closed(&self, tunnel_id: &str) {
        self.device_tunnel_callbacks.lock().remove(tunnel_id);
    }

    pub(crate) fn call_device_tunnel(
        &self,
        ctx: &LaunchContext,
        method: &str,
        frame: Value,
    ) -> PortResult<Value> {
        self.call_with_ctx(ctx, method, frame)
    }

    fn call(&self, rt: &DaemonRuntime, method: &str, frame: Value) -> PortResult<Value> {
        self.call_with_ctx(&LaunchContext::from_runtime(rt), method, frame)
    }

    fn call_with_ctx(
        &self,
        ctx: &LaunchContext,
        method: &str,
        mut frame: Value,
    ) -> PortResult<Value> {
        if self.shutting_down.load(Ordering::SeqCst) {
            return Err(unavailable("Web preview worker is shutting down"));
        }
        let timeout = if matches!(
            method,
            "session/preview-create" | "device-preview/tunnel-open"
        ) {
            CREATE_CALL_TIMEOUT
        } else {
            DEFAULT_CALL_TIMEOUT
        };
        for attempt in 0..2 {
            let id = self.serial.fetch_add(1, Ordering::Relaxed);
            frame["id"] = json!(id);
            let (tx, rx) = mpsc::channel();
            let (pending, stdin_ref, holds) = {
                let mut slot = self.worker.lock();
                if self.shutting_down.load(Ordering::SeqCst) {
                    return Err(unavailable("Web preview worker is shutting down"));
                }
                if slot
                    .as_ref()
                    .is_none_or(|w| w.reader.is_finished() || w.idle_exited.load(Ordering::SeqCst))
                {
                    *slot = Some(self.launch_with_ctx(ctx)?);
                }
                let w = slot
                    .as_ref()
                    .ok_or_else(|| unavailable("Web preview worker unavailable"))?;
                w.pending.lock().insert(id, tx);
                let write_ok = {
                    let mut stdin_guard = w.stdin.lock();
                    stdin_guard
                        .as_mut()
                        .is_some_and(|pipe| writeln!(pipe, "{frame}").is_ok())
                };
                if !write_ok {
                    w.pending.lock().remove(&id);
                    *slot = None;
                    if attempt == 0 {
                        continue;
                    }
                    return Err(unavailable("Failed to write request to web preview worker"));
                }
                (
                    Arc::clone(&w.pending),
                    Arc::clone(&w.stdin),
                    Arc::clone(&w.holds),
                )
            };
            let recv_res = rx.recv_timeout(timeout);
            pending.lock().remove(&id);
            match recv_res {
                Ok(WorkerCallOutcome::Ok(val)) => {
                    sync_worker_holds_on_response(&holds, method, &frame, &val);
                    return Ok(val);
                }
                Ok(WorkerCallOutcome::Err(err)) => return Err(err),
                Ok(WorkerCallOutcome::WorkerIdleExited) => {
                    let mut slot = self.worker.lock();
                    if slot
                        .as_ref()
                        .is_some_and(|w| Arc::ptr_eq(&w.stdin, &stdin_ref))
                    {
                        *slot = None;
                    }
                    if attempt == 0 {
                        continue;
                    }
                    return Err(unavailable("Web preview worker exited while idle"));
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    let was_idle = {
                        let mut slot = self.worker.lock();
                        let idle = slot.as_ref().is_some_and(|w| {
                            Arc::ptr_eq(&w.stdin, &stdin_ref)
                                && w.idle_exited.load(Ordering::SeqCst)
                        });
                        if slot
                            .as_ref()
                            .is_some_and(|w| Arc::ptr_eq(&w.stdin, &stdin_ref))
                        {
                            *slot = None;
                        }
                        idle
                    };
                    if was_idle && attempt == 0 {
                        continue;
                    }
                    return Err(unavailable("Web preview worker exited before replying"));
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    return Err(PortError::new(
                        PortErrorKind::Timeout,
                        format!("Web preview request '{method}' timed out"),
                    ));
                }
            }
        }
        Err(unavailable("Web preview worker unavailable"))
    }

    pub(super) fn close_session_if_running(
        &self,
        rt: &DaemonRuntime,
        ws: &WorkspaceId,
        sid: &SessionId,
        reason: &str,
    ) {
        let runtime_base_url = rt.resolve_preview_runtime_base_url(ws);
        self.close_session_with_ctx(
            &LaunchContext::from_runtime(rt),
            ws,
            &sid.0,
            reason,
            runtime_base_url,
        );
    }

    pub(super) fn close_session_with_ctx(
        &self,
        ctx: &LaunchContext,
        ws: &WorkspaceId,
        sid: &str,
        reason: &str,
        runtime_base_url: Option<String>,
    ) {
        let is_running = self
            .worker
            .lock()
            .as_ref()
            .is_some_and(|w| !w.reader.is_finished() && !w.idle_exited.load(Ordering::SeqCst));
        if !is_running {
            return;
        }
        let owner = ctx
            .resolve_data_plane()
            .ok()
            .and_then(|dp| dp.read_session_meta_entry(ws, sid).ok().flatten())
            .and_then(|m| m.owner_user_id)
            .unwrap_or_default();
        let frame = json!({
            "owner": owner,
            "runtimeBaseUrl": runtime_base_url,
            "method": "session/preview-cleanup",
            "params": {
                "machineId": ctx.machine_id.0,
                "workspaceId": ws.0,
                "sessionId": sid,
                "reason": reason,
            }
        });
        self.call_with_ctx(ctx, "session/preview-cleanup", frame)
            .log_debug_if_err("preview session cleanup failed");
    }
}

fn sync_worker_holds_on_response(
    holds: &WorkerHoldTracker,
    method: &str,
    frame: &Value,
    val: &Value,
) {
    let ws = frame["params"]["workspaceId"].as_str().unwrap_or("");
    let sid = frame["params"]["sessionId"].as_str().unwrap_or("");
    if ws.is_empty() || sid.is_empty() {
        return;
    }
    match method {
        "session/preview-endpoint-acquire" => {
            if val["success"] == true
                && let Some(eid) = val
                    .pointer("/endpoint/endpointId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
            {
                holds.add_endpoint(ws, sid, eid);
            }
        }
        "session/preview-endpoint-release" => {
            if let Some(eid) = frame["params"]["endpointId"]
                .as_str()
                .filter(|s| !s.is_empty())
            {
                holds.remove_endpoint(ws, sid, eid);
            }
        }
        "session/preview-cleanup" => {
            holds.clear_tunnel(ws, sid);
            holds.clear_session_endpoints(ws, sid);
        }
        "session/preview-revoke" => {
            let conn_status = val.pointer("/connection/status").and_then(Value::as_str);
            if frame["params"]["stopProcess"] == true && conn_status == Some("closed") {
                holds.clear_session_endpoints(ws, sid);
            }
            if conn_status.is_some_and(|s| !matches!(s, "active" | "creating")) {
                holds.clear_tunnel(ws, sid);
            }
        }
        "session/preview-create" | "session/preview-status"
            if val
                .pointer("/connection/status")
                .and_then(Value::as_str)
                .is_some_and(|s| !matches!(s, "active" | "creating")) =>
        {
            holds.clear_tunnel(ws, sid);
        }
        _ => {}
    }
}

struct PreparedPreviewContext {
    sid: SessionId,
    owner: String,
    runtime_base_url: Option<String>,
    local_project_id: Option<String>,
    is_archived: bool,
    deleted: bool,
    require_proof_for_stop_process: bool,
    owned_root_pids: Vec<u32>,
    params: Value,
    existing_preview: Option<Value>,
    dp: Arc<dyn DataPlaneSyncPort>,
    sink: Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>>,
}

impl PreparedPreviewContext {
    fn into_frame(self, method: &str) -> Value {
        json!({
            "owner": self.owner,
            "runtimeBaseUrl": self.runtime_base_url,
            "localProjectId": self.local_project_id,
            "isArchived": self.is_archived,
            "deleted": self.deleted,
            "requireProofForStopProcess": self.require_proof_for_stop_process,
            "ownedRootPids": self.owned_root_pids,
            "method": method,
            "params": self.params,
            "preview": self.existing_preview,
        })
    }
}

enum PreparePreviewOutcome {
    EarlyResponse(Value),
    Ready(Box<PreparedPreviewContext>),
}

#[derive(Debug)]
struct LoopbackProbeError {
    code: &'static str,
    message: String,
}

fn normalize_candidate_host(raw: &str) -> String {
    let trimmed = raw.trim().to_ascii_lowercase();
    trimmed
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(&trimmed)
        .to_owned()
}

fn normalize_loopback_target(
    candidate: &PreviewCandidateRecord,
) -> Result<Value, LoopbackProbeError> {
    let protocol = candidate.protocol.trim();
    if protocol != "http" && protocol != "https" {
        return Err(LoopbackProbeError {
            code: "invalid_protocol",
            message: "HTTP(S) only.".to_string(),
        });
    }
    if candidate.port == 0 {
        return Err(LoopbackProbeError {
            code: "invalid_port",
            message: format!("Invalid port: {}", candidate.port),
        });
    }
    let host = normalize_candidate_host(&candidate.host);
    let is_loopback =
        host == "localhost" || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback());
    if !is_loopback {
        return Err(LoopbackProbeError {
            code: "host_not_loopback",
            message: format!("Loopback host required: {}.", candidate.host),
        });
    }
    let normalized_path = match &candidate.path {
        Some(raw) => {
            let trimmed = raw.trim();
            let valid = trimmed.starts_with('/')
                && !trimmed.starts_with("//")
                && !trimmed
                    .get(..7)
                    .is_some_and(|p| p.eq_ignore_ascii_case("http://"))
                && !trimmed
                    .get(..8)
                    .is_some_and(|p| p.eq_ignore_ascii_case("https://"));
            if !valid {
                return Err(LoopbackProbeError {
                    code: "local_server_unreachable",
                    message: "Path must start with \"/\".".to_string(),
                });
            }
            Some(trimmed.to_owned())
        }
        None => None,
    };
    let mut target = json!({
        "protocol": protocol,
        "host": host,
        "port": candidate.port,
    });
    if let Some(p) = normalized_path {
        target["path"] = json!(p);
    }
    Ok(target)
}

fn format_probe_host(host: &str) -> String {
    if host.contains(':') {
        format!("[{host}]")
    } else {
        host.to_owned()
    }
}

fn probe_loopback_target(rt: &DaemonRuntime, target: &Value) -> Result<(), LoopbackProbeError> {
    let protocol = target["protocol"].as_str().unwrap_or("http").to_owned();
    let host = target["host"].as_str().unwrap_or("127.0.0.1").to_owned();
    let port = target["port"].as_u64().unwrap_or(0);
    let path = target["path"].as_str().unwrap_or("/").to_owned();
    let probe_hosts: Vec<String> = if host == "localhost" {
        vec!["::1".to_owned(), "127.0.0.1".to_owned()]
    } else {
        vec![host.clone()]
    };

    crate::invocation_context::block_on_runtime(rt, async move {
        let client = reqwest::Client::builder()
            .no_proxy()
            .danger_accept_invalid_certs(true)
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(LOOPBACK_PROBE_TIMEOUT)
            .timeout(LOOPBACK_PROBE_TIMEOUT)
            .build()
            .map_err(|e| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    format!("local_server_unreachable:{e}"),
                )
            })?;

        let futs: Vec<_> = probe_hosts
            .into_iter()
            .map(|h| {
                let c = client.clone();
                let url = format!("{protocol}://{}:{port}{path}", format_probe_host(&h));
                Box::pin(async move { c.head(&url).send().await })
            })
            .collect();
        match futures_util::future::select_ok(futs).await {
            Ok(_) => Ok(()),
            Err(first_err) => {
                let code = if first_err.is_connect() {
                    "port_not_listening"
                } else {
                    "local_server_unreachable"
                };
                let msg = if code == "port_not_listening" {
                    format!("No server on {host}:{port}.")
                } else {
                    format!("HTTP probe failed: {first_err}")
                };
                Err(PortError::new(
                    PortErrorKind::Unavailable,
                    format!("{code}\n{msg}"),
                ))
            }
        }
    })
    .map_err(|err| {
        if let Some((code, msg)) = err.message.split_once('\n') {
            LoopbackProbeError {
                code: if code == "port_not_listening" {
                    "port_not_listening"
                } else {
                    "local_server_unreachable"
                },
                message: msg.to_owned(),
            }
        } else {
            LoopbackProbeError {
                code: "local_server_unreachable",
                message: err.message,
            }
        }
    })
}

fn build_candidate_state_and_summary(
    existing_preview: Option<&Value>,
    candidate_payload: Value,
    status: &str,
    updated_at_ms: u64,
) -> (Value, serde_json::Map<String, Value>) {
    let mut state_map = existing_preview
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    state_map.insert("candidate".to_string(), candidate_payload);

    let mut summary = serde_json::Map::new();
    summary.insert(
        "previewCandidate".to_string(),
        json!({ "status": status, "updatedAt": updated_at_ms }),
    );
    if let Some(conn) = state_map.get("connection").and_then(Value::as_object)
        && let Some(conn_status) = conn.get("status").and_then(Value::as_str)
    {
        let mut conn_summary = serde_json::Map::new();
        conn_summary.insert("status".to_string(), json!(conn_status));
        if let Some(conn_updated) = conn.get("updatedAt") {
            conn_summary.insert("updatedAt".to_string(), conn_updated.clone());
        }
        summary.insert("previewConnection".to_string(), Value::Object(conn_summary));
    }
    (Value::Object(state_map), summary)
}

struct CandidateStatusUpdate<'a> {
    candidate_payload: Value,
    status: &'a str,
    validation: Value,
    updated_at_ms: u64,
}

fn persist_candidate_status_to_loro(
    dp: &Arc<dyn DataPlaneSyncPort>,
    sink: &Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>>,
    ws: &WorkspaceId,
    sid: &SessionId,
    mut update: CandidateStatusUpdate<'_>,
) -> PortResult<()> {
    let existing = dp.session_preview(ws, &sid.0, None)?;
    if let Some(obj) = update.candidate_payload.as_object_mut() {
        obj.insert("status".to_string(), json!(update.status));
        obj.insert("updatedAt".to_string(), json!(update.updated_at_ms));
        obj.insert("validation".to_string(), update.validation);
    }
    let (state, summary) = build_candidate_state_and_summary(
        (!existing.is_null()).then_some(&existing),
        update.candidate_payload,
        update.status,
        update.updated_at_ms,
    );
    persist_loro_and_notify(dp, sink, &ws.0, &sid.0, &state, &summary)
}

fn drain_pending_candidates(
    supervisor: Arc<Supervisor>,
    ctx: LaunchContext,
    key: (String, String),
) {
    let _bg_hold = ctx
        .tonbo_hold
        .enter_work(format!("preview:candidate-bg:{}:{}", key.0, key.1));
    loop {
        let job = {
            let mut pending = supervisor.pending_candidates.lock();
            if supervisor.shutting_down.load(Ordering::SeqCst) {
                pending.remove(&key);
                return;
            }
            let Some(entry) = pending.get_mut(&key) else {
                return;
            };
            let Some(job) = entry.next.take() else {
                entry.in_flight = false;
                pending.remove(&key);
                return;
            };
            job
        };

        let mut frame = job.frame;
        if let Ok(dp) = ctx.resolve_data_plane()
            && let Ok(latest_preview) =
                dp.session_preview(&job.workspace_id, &job.session_id.0, None)
        {
            frame["preview"] = json!(latest_preview);
        }

        let outcome = supervisor.call_with_ctx(&ctx, "session/preview-candidate-report", frame);
        let failure_message = match outcome {
            Ok(ref val) if val["success"] == true => None,
            Ok(val) => Some(
                val["message"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("Web preview candidate validation failed")
                    .to_owned(),
            ),
            Err(err) => Some(err.message),
        };

        if let Some(msg) = failure_message {
            let should_write_invalid = {
                let mut pending = supervisor.pending_candidates.lock();
                if supervisor.shutting_down.load(Ordering::SeqCst) {
                    pending.remove(&key);
                    return;
                }
                match pending.get_mut(&key) {
                    Some(entry) if entry.next.is_some() || entry.generation != job.generation => {
                        false
                    }
                    Some(_) => {
                        pending.remove(&key);
                        true
                    }
                    None => false,
                }
            };
            if should_write_invalid && let Ok(dp) = ctx.resolve_data_plane() {
                let now_ms = ctx.clock.now_epoch_ms().as_u64();
                persist_candidate_status_to_loro(
                    &dp,
                    &ctx.push_sink_slot,
                    &job.workspace_id,
                    &job.session_id,
                    CandidateStatusUpdate {
                        candidate_payload: job.candidate_payload,
                        status: "invalid",
                        validation: json!({
                            "lastCheckedAt": now_ms,
                            "stage": "report",
                            "ok": false,
                            "errorCode": "preview_runtime_unavailable",
                            "message": msg,
                        }),
                        updated_at_ms: now_ms,
                    },
                )
                .log_warn_if_err("failed to persist preview runtime failure state");
                return;
            }
            if should_write_invalid {
                return;
            }
        }
    }
}

fn enqueue_candidate_report(
    supervisor: &Arc<Supervisor>,
    ctx: LaunchContext,
    ws: WorkspaceId,
    sid: SessionId,
    frame: Value,
    candidate_payload: Value,
) {
    let key = (ws.0.clone(), sid.0.clone());
    let should_spawn = {
        let mut pending = supervisor.pending_candidates.lock();
        let entry = pending.entry(key.clone()).or_default();
        entry.generation = entry.generation.saturating_add(1);
        let generation = entry.generation;
        entry.next = Some(PendingCandidateJob {
            generation,
            workspace_id: ws,
            session_id: sid,
            frame,
            candidate_payload,
        });
        if entry.in_flight {
            false
        } else {
            entry.in_flight = true;
            true
        }
    };
    if should_spawn {
        let sup = Arc::clone(supervisor);
        std::thread::spawn(move || drain_pending_candidates(sup, ctx, key));
    }
}

impl DaemonRuntime {
    #[cfg(any(test, feature = "test-support"))]
    pub fn set_web_preview_worker_override_for_test(&self, node: PathBuf, script: PathBuf) {
        self.preview_worker.set_worker_override(node, script);
    }

    #[cfg(any(test, feature = "test-support"))]
    pub fn set_web_preview_extra_env_for_test(&self, env: BTreeMap<String, String>) {
        self.preview_worker.set_worker_extra_env(env);
    }

    #[cfg(any(test, feature = "test-support"))]
    pub fn set_web_preview_before_launch_for_test(&self, hook: BeforeLaunchHook) {
        self.preview_worker.set_before_launch_hook(hook);
    }

    pub(super) fn resolve_preview_runtime_base_url(&self, _ws: &WorkspaceId) -> Option<String> {
        match self.deps.artifacts.source() {
            ManagedArtifactSource::PublicDefault { base_url }
            | ManagedArtifactSource::Mirror { base_url }
                if self.is_connected_composition() =>
            {
                Some(base_url.clone())
            }
            _ => None,
        }
    }

    fn collect_session_owned_root_pids(&self, ws: &WorkspaceId, sid: &SessionId) -> Vec<u32> {
        let mut pids = self.deps.pty.list_session_terminal_pids(sid);
        if let Some(runner) = &self.loro_runner
            && let Some(port) = runner.live_warm_acp_port(ws, &sid.0)
            && let Some(pid) = port.process_id()
            && !pids.contains(&pid)
        {
            pids.push(pid);
        }
        if let Some(handle) = self.session_handle(ws, sid)
            && let Ok(Some(pid)) = crate::invocation_context::block_on_runtime(self, async move {
                handle.inspect_live_agent_pid().await
            })
            && !pids.contains(&pid)
        {
            pids.push(pid);
        }
        pids
    }

    fn prepare_session_preview_context(
        &self,
        caller: &VerifiedPrincipal,
        ws: &WorkspaceId,
        method: &str,
        mut params: Value,
    ) -> PortResult<PreparePreviewOutcome> {
        let denied = || PortError::new(PortErrorKind::Forbidden, "preview session access denied");
        let security_mode = crate::invocation_context::effective_workspace_security_mode(self, ws);
        let ordinary = matches!(security_mode, lody_ports::WorkspaceSecurityMode::Plaintext);
        let sid = SessionId(
            params["sessionId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "missing sessionId"))?
                .to_owned(),
        );
        let machine = &self.deps.machine_id;
        if let VerifiedPrincipal::AgentSession {
            session_id,
            workspace_id,
            machine_id,
            ..
        } = caller
            && (session_id != &sid
                || workspace_id != ws
                || machine_id != machine
                || method != "session/preview-candidate-report")
        {
            return Err(denied());
        }
        let dp = self
            .data_plane_slot
            .read()
            .clone()
            .or_else(|| self.data_plane.clone())
            .ok_or_else(|| unavailable("Web preview data plane unavailable"))?;
        if matches!(caller, VerifiedPrincipal::ConnectedMember { .. }) && !ordinary {
            return Err(denied());
        }
        if matches!(caller, VerifiedPrincipal::EncryptedMember { .. })
            && !matches!(
                method,
                "session/preview-create" | "session/preview-revoke" | "session/preview-status"
            )
        {
            return Err(denied());
        }
        let scope_mismatch = params["workspaceId"].as_str().is_some_and(|w| w != ws.0)
            || params["machineId"].as_str().is_some_and(|m| m != machine.0);
        if scope_mismatch {
            return Ok(PreparePreviewOutcome::EarlyResponse(json!({
                "type": format!("{method}_response"),
                "sessionId": sid.0,
                "success": false,
                "error": "session_mismatch",
                "message": "Preview request does not match this CLI machine or workspace.",
            })));
        }
        let Some(meta) = dp.read_session_meta_entry(ws, &sid.0)? else {
            return Ok(PreparePreviewOutcome::EarlyResponse(json!({
                "type": format!("{method}_response"),
                "sessionId": sid.0,
                "success": false,
                "error": "session_not_found",
                "message": format!("Session not found: {}", sid.0),
            })));
        };
        if meta.is_deleted {
            return Ok(PreparePreviewOutcome::EarlyResponse(json!({
                "type": format!("{method}_response"),
                "sessionId": sid.0,
                "success": false,
                "error": "session_not_found",
                "message": format!("Session not found: {}", sid.0),
            })));
        }
        if meta.machine_id != machine.0 {
            return Ok(PreparePreviewOutcome::EarlyResponse(json!({
                "type": format!("{method}_response"),
                "sessionId": sid.0,
                "success": false,
                "error": "session_mismatch",
                "message": "Preview request does not match this CLI machine or workspace.",
            })));
        }
        if meta.is_archived {
            return Ok(PreparePreviewOutcome::EarlyResponse(json!({
                "type": format!("{method}_response"),
                "sessionId": sid.0,
                "success": false,
                "error": "session_archived",
                "message": "Archived sessions cannot manage remote previews.",
            })));
        }
        let owner = meta.owner_user_id.clone().ok_or_else(denied)?;
        match caller {
            VerifiedPrincipal::LocalHost { .. } => {
                if params["requestedByUserId"]
                    .as_str()
                    .is_some_and(|u| u != owner)
                    || caller.effective_user_id().is_some_and(|u| u.0 != owner)
                {
                    return Err(denied());
                }
                if params
                    .get("requestedByUserId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .is_none_or(str::is_empty)
                {
                    params["requestedByUserId"] = json!(owner);
                }
            }
            VerifiedPrincipal::ConnectedMember { user_id, .. } => {
                let req_uid = params["requestedByUserId"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        PortError::new(PortErrorKind::InvalidInput, "missing requestedByUserId")
                    })?;
                if req_uid != user_id.0 {
                    return Err(denied());
                }
                if method == "session/preview-revoke"
                    && params["stopProcess"] == true
                    && !params.get("proof").is_some_and(Value::is_object)
                {
                    return Ok(PreparePreviewOutcome::EarlyResponse(json!({
                        "type": "session/preview-revoke_response",
                        "sessionId": sid.0,
                        "success": false,
                        "error": "grant_denied",
                        "message": "Stopping the preview process requires preview control authorization.",
                    })));
                }
            }
            VerifiedPrincipal::AgentSession { .. } => {}
            VerifiedPrincipal::EncryptedMember {
                account_id,
                device_pubkey_hex,
                ..
            } => {
                let lody_ports::WorkspaceSecurityMode::Encrypted { genesis_hash } = &security_mode
                else {
                    return Err(denied());
                };
                if !crate::invocation_context::caller_authorized_for_encrypted_workspace(
                    self,
                    caller,
                    ws,
                    &sid,
                    genesis_hash,
                ) {
                    return Err(denied());
                }
                let req_uid = params["requestedByUserId"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        PortError::new(PortErrorKind::InvalidInput, "missing requestedByUserId")
                    })?;
                if req_uid != account_id.0 {
                    return Err(denied());
                }
                let lp = meta
                    .local_project_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| LocalProjectId(s.to_owned()));
                if !verify_e2ee_preview_access_blocking(
                    &self.e2ee_gateway,
                    self.owned_tokio.as_ref(),
                    ws,
                    device_pubkey_hex,
                    account_id,
                    &sid,
                    lp.as_ref(),
                )
                .unwrap_or(false)
                {
                    return Err(denied());
                }
            }
        }

        let base = if method == "session/preview-candidate-report" && !ordinary {
            None
        } else {
            self.resolve_preview_runtime_base_url(ws)
        };
        let owned_root_pids = if method == "session/preview-revoke" && params["stopProcess"] == true
        {
            self.collect_session_owned_root_pids(ws, &sid)
        } else {
            Vec::new()
        };
        params["workspaceId"] = json!(ws.0);
        params["machineId"] = json!(machine.0);
        let existing_preview = dp.session_preview(ws, &sid.0, None)?;
        Ok(PreparePreviewOutcome::Ready(Box::new(
            PreparedPreviewContext {
                sid,
                owner,
                runtime_base_url: base,
                local_project_id: meta.local_project_id,
                is_archived: meta.is_archived,
                deleted: meta.is_deleted,
                require_proof_for_stop_process: matches!(
                    caller,
                    VerifiedPrincipal::ConnectedMember { .. }
                ),
                owned_root_pids,
                params,
                existing_preview: (!existing_preview.is_null()).then_some(existing_preview),
                dp,
                sink: Arc::clone(&self.push_sink_slot),
            },
        )))
    }

    pub(crate) fn request_preview(
        &self,
        caller: &VerifiedPrincipal,
        ws: &WorkspaceId,
        method: &str,
        params: Value,
    ) -> PortResult<Value> {
        let denied = || PortError::new(PortErrorKind::Forbidden, "preview session access denied");
        let ordinary = matches!(
            crate::invocation_context::effective_workspace_security_mode(self, ws),
            lody_ports::WorkspaceSecurityMode::Plaintext
        );
        if method == "machine/preview-control" {
            if matches!(
                caller,
                VerifiedPrincipal::AgentSession { .. } | VerifiedPrincipal::EncryptedMember { .. }
            ) || (caller.is_remote() && !ordinary)
            {
                return Err(denied());
            }
            let frame = json!({
                "method": "machine/preview-control",
                "machineId": self.deps.machine_id.0,
                "params": params,
            });
            return self.preview_worker.call(self, method, frame);
        }

        match self.prepare_session_preview_context(caller, ws, method, params)? {
            PreparePreviewOutcome::EarlyResponse(val) => Ok(val),
            PreparePreviewOutcome::Ready(ctx) => {
                let _e2ee_guard = if let VerifiedPrincipal::EncryptedMember {
                    account_id,
                    device_pubkey_hex,
                    ..
                } = caller
                {
                    let key = (ws.0.clone(), ctx.sid.0.clone(), account_id.0.clone());
                    let mut map = self.preview_worker.active_e2ee_devices.lock();
                    match map.get_mut(&key) {
                        Some((existing_hex, count)) => {
                            *existing_hex = device_pubkey_hex.clone();
                            *count += 1;
                        }
                        None => {
                            map.insert(key.clone(), (device_pubkey_hex.clone(), 1));
                        }
                    }
                    Some(ActiveE2eeDeviceGuard {
                        map: Arc::clone(&self.preview_worker.active_e2ee_devices),
                        key,
                    })
                } else {
                    None
                };
                self.preview_worker
                    .call(self, method, ctx.into_frame(method))
            }
        }
    }

    pub(crate) fn report_preview_candidate(
        &self,
        caller: &VerifiedPrincipal,
        ws: &WorkspaceId,
        candidate: &mut PreviewCandidateRecord,
    ) -> PortResult<()> {
        let mut target = json!({
            "protocol": candidate.protocol,
            "host": candidate.host,
            "port": candidate.port,
        });
        if let Some(path) = &candidate.path {
            target["path"] = json!(path);
        }
        let mut source = json!({
            "toolName": "lody_report_preview_candidate",
            "devServerType": candidate.dev_server_type,
            "command": candidate.command,
            "cwd": candidate.cwd,
            "pid": candidate.pid,
        });
        if let Some(fields) = source.as_object_mut() {
            fields.retain(|_, v| !v.is_null());
        }
        let params = json!({
            "sessionId": candidate.session_id.0,
            "target": target,
            "source": source,
        });

        let prepared = match self.prepare_session_preview_context(
            caller,
            ws,
            "session/preview-candidate-report",
            params,
        )? {
            PreparePreviewOutcome::EarlyResponse(val) => {
                return Err(unavailable(
                    val["message"].as_str().unwrap_or("preview probe failed"),
                ));
            }
            PreparePreviewOutcome::Ready(ctx) => ctx,
        };

        if self.preview_worker.can_report_candidate_sync(self) {
            self.preview_worker
                .invalidate_pending_candidate(ws, &prepared.sid);
            let result = self.preview_worker.call(
                self,
                "session/preview-candidate-report",
                prepared.into_frame("session/preview-candidate-report"),
            )?;
            if result["success"] != true {
                return Err(unavailable(
                    result["message"].as_str().unwrap_or("preview probe failed"),
                ));
            }
            candidate.status = Some(
                result["candidate"]["status"]
                    .as_str()
                    .unwrap_or("available")
                    .to_owned(),
            );
            return Ok(());
        }

        // Cold runtime preparation: verify target syntax and loopback reachability synchronously,
        // write honest `validating` state to Loro/Meta, and finish worker handoff in the background
        // so short-timeout entrypoints (`lody mcp stdio`) do not block behind slow Node installs.
        let sid = prepared.sid.clone();
        let dp = Arc::clone(&prepared.dp);
        let sink = Arc::clone(&prepared.sink);
        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
        let candidate_id = self.deps.ids.next_uuid();
        let reported_at_ms = u64::try_from(candidate.reported_at_ms).unwrap_or(now_ms);
        let raw_target = target.clone();
        let base_candidate = |target_val: Value| {
            json!({
                "candidateId": candidate_id,
                "target": target_val,
                "source": source,
                "reportedAt": reported_at_ms,
            })
        };

        let normalized_target = match normalize_loopback_target(candidate) {
            Ok(norm) => norm,
            Err(fail) => {
                self.preview_worker.invalidate_pending_candidate(ws, &sid);
                persist_candidate_status_to_loro(
                    &dp,
                    &sink,
                    ws,
                    &sid,
                    CandidateStatusUpdate {
                        candidate_payload: base_candidate(raw_target),
                        status: "invalid",
                        validation: json!({
                            "lastCheckedAt": now_ms,
                            "stage": "report",
                            "ok": false,
                            "errorCode": fail.code,
                            "message": fail.message,
                        }),
                        updated_at_ms: now_ms,
                    },
                )?;
                return Err(unavailable(fail.message));
            }
        };

        if let Err(fail) = probe_loopback_target(self, &normalized_target) {
            self.preview_worker.invalidate_pending_candidate(ws, &sid);
            persist_candidate_status_to_loro(
                &dp,
                &sink,
                ws,
                &sid,
                CandidateStatusUpdate {
                    candidate_payload: base_candidate(normalized_target),
                    status: "invalid",
                    validation: json!({
                        "lastCheckedAt": now_ms,
                        "stage": "report",
                        "ok": false,
                        "errorCode": fail.code,
                        "message": fail.message,
                    }),
                    updated_at_ms: now_ms,
                },
            )?;
            return Err(unavailable(fail.message));
        }

        let candidate_payload = base_candidate(normalized_target);
        persist_candidate_status_to_loro(
            &dp,
            &sink,
            ws,
            &sid,
            CandidateStatusUpdate {
                candidate_payload: candidate_payload.clone(),
                status: "validating",
                validation: json!({
                    "lastCheckedAt": now_ms,
                    "stage": "report",
                    "ok": true,
                }),
                updated_at_ms: now_ms,
            },
        )?;
        enqueue_candidate_report(
            &self.preview_worker,
            LaunchContext::from_runtime(self),
            ws.clone(),
            sid,
            prepared.into_frame("session/preview-candidate-report"),
            candidate_payload,
        );
        candidate.status = Some("validating".to_string());
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::DaemonDependencies;
    use lody_engine::{
        EngineScheduleRepo, FlockProjectStore, LoroEngineHub, RepoEngineClient, RoostHistoryStore,
    };
    use lody_ports::{
        AcpEventSink, AcpLauncherPort, AcpSessionPort, AcpSpawnSpec, AdmissionVerdict,
        AdmittedTurnInput, ArtifactRegistryPort, AuthMethodDescriptor, BackendNetworkPolicy,
        BackendPort, BackendProfile, CapabilitySet, ControlPlanePort, DataPlanePushSink,
        DataPlaneRoom, DataPlaneSyncPort, InboxStorePort, InstalledArtifact, MachineAccessCheck,
        MachineAccessDecision, MachineId, ManagedArtifactSource, PortError, PortResult, ProfileId,
        PtyPort, SequentialIdGenerator, SessionId, StaticMachineIdentity, StorageLeaseMode,
        StreamsSyncToken, SubmissionStage, TerminalOpenSpec, TurnId, UnavailableAutomationSandbox,
        UnavailableAutomationStore, UnavailableGithubPollerClient, UnavailablePrPollerStore,
        UnavailableScheduleLedger, UserId, VerifiedPrincipal, VirtualClock,
        WellKnownDiscoveryDocument, WorkspaceId,
    };
    use lody_worktree::{GitWorktreeManager, LocalTurnDiffStore};
    use std::path::Path;
    use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};

    struct DisabledAgentAndInbox {
        source: ManagedArtifactSource,
    }

    impl InboxStorePort for DisabledAgentAndInbox {
        fn store_name(&self) -> &'static str {
            "disabled"
        }
        fn admit_turn(&self, _: &AdmittedTurnInput) -> PortResult<AdmissionVerdict> {
            Err(PortError::capability_unavailable("inbox"))
        }
        fn claim_next_runnable(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
        ) -> PortResult<Option<AdmittedTurnInput>> {
            Ok(None)
        }
        fn update_submission_stage(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &TurnId,
            _: SubmissionStage,
        ) -> PortResult<()> {
            Err(PortError::capability_unavailable("inbox"))
        }
        fn set_inbox_paused(&self, _: &WorkspaceId, _: &SessionId, _: bool) -> PortResult<()> {
            Err(PortError::capability_unavailable("inbox"))
        }
    }

    impl ArtifactRegistryPort for DisabledAgentAndInbox {
        fn source(&self) -> &ManagedArtifactSource {
            &self.source
        }
        fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
            Err(PortError::capability_unavailable("artifacts"))
        }
    }

    impl AcpLauncherPort for DisabledAgentAndInbox {
        fn max_concurrent_starts(&self) -> usize {
            1
        }
        fn launch_session(
            &self,
            _: &AcpSpawnSpec,
            _: Arc<dyn AcpEventSink>,
        ) -> PortResult<Box<dyn AcpSessionPort>> {
            Err(PortError::capability_unavailable("acp"))
        }
    }

    #[derive(Default)]
    struct RecordingPushSink {
        rooms: Mutex<Vec<(String, DataPlaneRoom)>>,
    }

    impl DataPlanePushSink for RecordingPushSink {
        fn notify_room_updated(&self, workspace_id: &str, room: DataPlaneRoom) {
            self.rooms.lock().push((workspace_id.to_owned(), room));
        }

        fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
    }

    struct MockPreviewControlPlane {
        accept_proof: AtomicBool,
        access_checks: Mutex<Vec<MachineAccessCheck>>,
        verify_calls: Mutex<Vec<Value>>,
    }

    impl ControlPlanePort for MockPreviewControlPlane {
        fn verify_machine_access(
            &self,
            check: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            self.access_checks.lock().push(check.clone());
            if check.requester_user_id.0 == "teammate-ok" {
                Ok(MachineAccessDecision::Allowed)
            } else {
                Ok(MachineAccessDecision::Denied {
                    reason: "project_not_shared".to_string(),
                })
            }
        }

        fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
            Ok(())
        }

        fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("streams"))
        }

        fn verify_session_history_read(
            &self,
            _: &WorkspaceId,
            _: &MachineId,
            _: &SessionId,
            _: &str,
        ) -> PortResult<bool> {
            Ok(true)
        }

        fn verify_session_preview_control(&self, input: &Value) -> PortResult<Value> {
            self.verify_calls.lock().push(input.clone());
            if !self.accept_proof.load(AtomicOrdering::SeqCst) {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "Control proof rejected by mock cloud",
                ));
            }
            let requester = input
                .pointer("/intent/requesterUserId")
                .and_then(Value::as_str)
                .unwrap_or("alice");
            Ok(json!({
                "requesterUserId": requester,
                "expiresAt": 1_900_000_000_000u64,
            }))
        }

        fn has_authenticated_session(&self) -> Option<bool> {
            Some(true)
        }

        fn authenticated_user_id(&self) -> PortResult<Option<UserId>> {
            Ok(Some(UserId("alice".to_string())))
        }
    }

    struct MockPreviewBackend {
        profile: BackendProfile,
        control: MockPreviewControlPlane,
    }

    impl BackendPort for MockPreviewBackend {
        fn profile(&self) -> &BackendProfile {
            &self.profile
        }

        fn control_plane(&self) -> &dyn ControlPlanePort {
            &self.control
        }
    }

    fn resolve_node_binary() -> PathBuf {
        let out = std::process::Command::new("which")
            .arg("node")
            .output()
            .expect("which node");
        assert!(
            out.status.success(),
            "node binary must be in PATH for web_preview tests"
        );
        PathBuf::from(String::from_utf8_lossy(&out.stdout).trim())
    }

    fn write_test_worker_script(dir: &Path, log_path: &Path, idle_once_flag: &Path) -> PathBuf {
        let script_path = dir.join("mock-preview-worker.mjs");
        let log_json = serde_json::to_string(&log_path.to_string_lossy().into_owned()).unwrap();
        let idle_flag_json =
            serde_json::to_string(&idle_once_flag.to_string_lossy().into_owned()).unwrap();
        let script = format!(
            r#"import {{ appendFileSync, existsSync, writeFileSync }} from 'node:fs';
import {{ randomUUID }} from 'node:crypto';
import {{ createInterface }} from 'node:readline';

const logPath = {log_json};
const idleOnceFlag = {idle_flag_json};
const pending = new Map();
const rl = createInterface({{ input: process.stdin }});
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
const callHost = (method, params) => new Promise((resolve, reject) => {{
  const id = randomUUID();
  pending.set(id, {{ resolve, reject }});
  send({{ type: 'host-rpc', id, method, params }});
}});

rl.on('line', (line) => {{
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'host-rpc-response') {{
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error));
    else p.resolve(msg.result);
    return;
  }}
  void (async () => {{
    appendFileSync(logPath, JSON.stringify({{
      method: msg.method,
      owner: msg.owner,
      localProjectId: msg.localProjectId ?? null,
      requireProofForStopProcess: msg.requireProofForStopProcess ?? false,
      ownedRootPids: msg.ownedRootPids ?? [],
      runtimeBaseUrl: msg.runtimeBaseUrl ?? null,
      params: msg.params,
    }}) + '\n');
    const {{ method, params }} = msg;
    if (method === 'machine/preview-control') {{
      send({{ id: msg.id, result: {{ type: 'machine/preview-control_response', machineId: msg.machineId, success: true, runtimeNonce: 'nonce-test-1' }} }});
      return;
    }}
    if (method === 'session/preview-create') {{
      if (params.requestedByUserId && params.requestedByUserId !== msg.owner) {{
        const access = await callHost('verify-session-access', {{
          workspaceId: params.workspaceId,
          sessionId: params.sessionId,
          requesterUserId: params.requestedByUserId,
          localProjectId: msg.localProjectId,
        }});
        if (!access.allowed) {{
          send({{ id: msg.id, result: {{ type: 'session/preview-create_response', sessionId: params.sessionId, success: false, error: 'grant_denied', message: access.message ?? 'denied' }} }});
          return;
        }}
      }}
      const activePreview = {{
        connection: {{
          status: 'active',
          endpointId: 'ep-test-1',
          publicUrl: 'https://sim-preview.example.test/?session=' + params.sessionId,
          target: params.target,
          updatedAt: 1797292801000,
        }},
      }};
      await callHost('upsert-preview-state', {{
        workspaceId: params.workspaceId,
        sessionId: params.sessionId,
        preview: activePreview,
        summary: {{ previewConnection: {{ status: 'active', updatedAt: 1797292801000 }} }},
      }});
      send({{ id: msg.id, result: {{ type: 'session/preview-create_response', sessionId: params.sessionId, success: true, connection: activePreview.connection }} }});
      return;
    }}
    if (method === 'session/preview-status') {{
      if (params.mode === 'crash') {{
        process.stderr.write('simulated worker stderr crash line\n');
        process.exit(42);
      }}
      if (params.mode === 'idle-exit' && !existsSync(idleOnceFlag)) {{
        writeFileSync(idleOnceFlag, 'done');
        send({{ type: 'worker-idle-exit' }});
        process.exit(0);
      }}
      if (params.proof) {{
        try {{
          await callHost('verify-control', {{
            intent: {{
              workspaceId: params.workspaceId,
              machineId: params.machineId,
              sessionId: params.sessionId,
              requesterUserId: params.requestedByUserId,
              operation: {{ action: 'status' }},
            }},
            requestToken: params.proof.requestToken,
            localProjectId: msg.localProjectId,
          }});
        }} catch (err) {{
          send({{ id: msg.id, result: {{ type: 'session/preview-status_response', sessionId: params.sessionId, success: false, error: 'grant_denied', message: err.message }} }});
          return;
        }}
      }}
      send({{ id: msg.id, result: {{ type: 'session/preview-status_response', sessionId: params.sessionId, success: true, connection: msg.preview?.connection ?? null }} }});
      return;
    }}
    if (method === 'session/preview-revoke') {{
      if (params.proof) {{
        try {{
          await callHost('verify-control', {{
            intent: {{
              workspaceId: params.workspaceId,
              machineId: params.machineId,
              sessionId: params.sessionId,
              requesterUserId: params.requestedByUserId,
              operation: {{ action: 'revoke', stopProcess: params.stopProcess === true }},
            }},
            requestToken: params.proof.requestToken,
            localProjectId: msg.localProjectId,
          }});
        }} catch (err) {{
          send({{ id: msg.id, result: {{ type: 'session/preview-revoke_response', sessionId: params.sessionId, success: false, error: 'grant_denied', message: err.message }} }});
          return;
        }}
      }}
      const closed = {{
        connection: {{
          status: 'closed',
          closedReason: 'revoked',
          updatedAt: 1797292802000,
        }},
      }};
      await callHost('upsert-preview-state', {{
        workspaceId: params.workspaceId,
        sessionId: params.sessionId,
        preview: closed,
        summary: {{ previewConnection: {{ status: 'closed', updatedAt: 1797292802000 }} }},
      }});
      send({{ id: msg.id, result: {{ type: 'session/preview-revoke_response', sessionId: params.sessionId, success: true, connection: closed.connection }} }});
      return;
    }}
    if (method === 'session/preview-cleanup') {{
      await callHost('upsert-preview-state', {{
        workspaceId: params.workspaceId,
        sessionId: params.sessionId,
        preview: {{ connection: {{ status: 'closed', closedReason: params.reason ?? 'session_ended', updatedAt: 1797292803000 }} }},
        summary: {{ previewConnection: {{ status: 'closed', updatedAt: 1797292803000 }} }},
      }});
      send({{ id: msg.id, result: {{ type: 'session/preview-cleanup_response', sessionId: params.sessionId, success: true }} }});
      return;
    }}
    send({{ id: msg.id, error: {{ kind: 'invalid_input', message: 'Unhandled test method: ' + method }} }});
  }})().catch((err) => {{
    send({{ id: msg.id, error: {{ kind: 'internal', message: err.message }} }});
  }});
}});
"#
        );
        std::fs::write(&script_path, script).unwrap();
        script_path
    }

    fn seed_session(
        hub: &Arc<LoroEngineHub>,
        ws: &WorkspaceId,
        sid: &str,
        machine: &MachineId,
        owner: &str,
        local_project_id: Option<&str>,
    ) {
        let meta_entry = format!("session-{sid}");
        hub.flock_put_batch(
            ws,
            &DataPlaneRoom::Meta,
            &[(&["e", &meta_entry], &json!(true))],
        )
        .unwrap();
        let mut fields = BTreeMap::from([
            ("userId".to_string(), json!(owner)),
            ("machineId".to_string(), json!(machine.0)),
        ]);
        if let Some(pid) = local_project_id {
            fields.insert(
                "project".to_string(),
                json!({ "kind": "local", "localProjectId": pid }),
            );
        }
        hub.update_loro_session_meta_fields(ws, sid, &fields)
            .unwrap();
    }

    fn build_runtime(
        dir: &Path,
        backend: Arc<MockPreviewBackend>,
        pty: Arc<crate::pty::PortablePtyManager>,
        push_sink: Arc<RecordingPushSink>,
    ) -> (DaemonRuntime, Arc<LoroEngineHub>, WorkspaceId, MachineId) {
        let machine = MachineId("m-preview-test".to_string());
        let ws = WorkspaceId("ws-preview-test".to_string());
        let hub = LoroEngineHub::in_memory(machine.clone());
        let clock = Arc::new(VirtualClock::new(1_797_292_800_000));
        let runtime = DaemonRuntime::new(DaemonDependencies {
            machine_id: machine.clone(),
            identity: Arc::new(StaticMachineIdentity(machine.clone())),
            default_cwd: dir.to_path_buf(),
            shell_command: ("/bin/sh".into(), vec![]),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::new(RepoEngineClient::new(Arc::clone(&hub))),
            history: Arc::new(RoostHistoryStore::new(Arc::clone(&hub))),
            inbox: Arc::new(DisabledAgentAndInbox {
                source: ManagedArtifactSource::PublicDefault {
                    base_url: "https://runtime.example.test".to_string(),
                },
            }),
            projects: Arc::new(FlockProjectStore::new(Arc::clone(&hub), ws.clone())),
            schedule_repo: Arc::new(EngineScheduleRepo::new(Arc::clone(&hub))),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(UnavailableGithubPollerClient),
            diff_store: Arc::new(LocalTurnDiffStore::new(dir)),
            artifacts: Arc::new(DisabledAgentAndInbox {
                source: ManagedArtifactSource::PublicDefault {
                    base_url: "https://runtime.example.test".to_string(),
                },
            }),
            acp: Arc::new(DisabledAgentAndInbox {
                source: ManagedArtifactSource::PublicDefault {
                    base_url: "https://runtime.example.test".to_string(),
                },
            }),
            pty,
            worktree: Arc::new(GitWorktreeManager::new(dir)),
            backend: Some(backend),
            clock,
            ids: Arc::new(SequentialIdGenerator::default()),
        })
        .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>)
        .with_data_dir(dir.join("lody-data"));
        runtime.attach_data_plane_push_sink(push_sink);
        (runtime, hub, ws, machine)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn supervisor_handles_auth_writeback_owned_pids_crash_recovery_idle_retry_and_cleanup() {
        let dir = tempfile::tempdir().unwrap();
        let log_path = dir.path().join("worker-calls.jsonl");
        let idle_flag = dir.path().join("idle-once.flag");
        let script = write_test_worker_script(dir.path(), &log_path, &idle_flag);
        let backend = Arc::new(MockPreviewBackend {
            profile: BackendProfile {
                profile_id: ProfileId("cloud-preview".to_string()),
                server_origin: "https://lody.example.test".to_string(),
                discovery: WellKnownDiscoveryDocument {
                    schema_version: 1,
                    instance_id: "inst-preview".to_string(),
                    control_api_url: "https://lody.example.test/api".to_string(),
                    auth_issuer_url: "https://auth.example.test".to_string(),
                    site_origin: None,
                    auth_methods: vec![AuthMethodDescriptor::PersonalAccessToken],
                    streams_sync_url: None,
                    blob_service_url: None,
                    artifact_mirror_url: None,
                    preview_tunnel_url: None,
                    iroh_relays: None,
                    capabilities: CapabilitySet::default(),
                },
                network: BackendNetworkPolicy::default(),
            },
            control: MockPreviewControlPlane {
                accept_proof: AtomicBool::new(false),
                access_checks: Mutex::new(Vec::new()),
                verify_calls: Mutex::new(Vec::new()),
            },
        });
        let pty = Arc::new(crate::pty::PortablePtyManager::new());
        let push_sink = Arc::new(RecordingPushSink::default());
        let (runtime, hub, ws, machine) = build_runtime(
            dir.path(),
            Arc::clone(&backend),
            Arc::clone(&pty),
            Arc::clone(&push_sink),
        );
        runtime
            .preview_worker
            .set_worker_override(resolve_node_binary(), script);

        let sid = SessionId("sess-wp-1".to_string());
        seed_session(&hub, &ws, &sid.0, &machine, "alice", Some("proj-shared-1"));

        // 1. `machine/preview-control` returns shared nonce and rejects AgentSession callers.
        let machine_ctrl = runtime
            .request_preview(
                &VerifiedPrincipal::ConnectedMember {
                    profile_id: ProfileId("cloud-preview".to_string()),
                    user_id: UserId("teammate-ok".to_string()),
                },
                &ws,
                "machine/preview-control",
                json!({ "machineId": machine.0 }),
            )
            .unwrap();
        assert_eq!(machine_ctrl["runtimeNonce"], "nonce-test-1");
        let agent_denied = runtime
            .request_preview(
                &VerifiedPrincipal::AgentSession {
                    session_id: sid.clone(),
                    workspace_id: ws.clone(),
                    machine_id: machine.clone(),
                    account_id: None,
                },
                &ws,
                "session/preview-create",
                json!({ "sessionId": sid.0 }),
            )
            .unwrap_err();
        assert_eq!(agent_denied.kind, PortErrorKind::Forbidden);
        let encrypted_denied = runtime
            .request_preview(
                &VerifiedPrincipal::EncryptedMember {
                    profile_id: ProfileId("cloud-preview".to_string()),
                    account_id: UserId("teammate-ok".to_string()),
                    execution_user_id: UserId("teammate-ok".to_string()),
                    device_pubkey_hex: "00".repeat(32),
                },
                &ws,
                "machine/preview-control",
                json!({ "machineId": machine.0 }),
            )
            .unwrap_err();
        assert_eq!(encrypted_denied.kind, PortErrorKind::Forbidden);

        // 2. Denied teammate fails `verify-session-access`; allowed teammate succeeds and persists Loro + Meta.
        let target = json!({ "protocol": "http", "host": "127.0.0.1", "port": 3100 });
        let denied_create = runtime
            .request_preview(
                &VerifiedPrincipal::ConnectedMember {
                    profile_id: ProfileId("cloud-preview".to_string()),
                    user_id: UserId("teammate-denied".to_string()),
                },
                &ws,
                "session/preview-create",
                json!({
                    "sessionId": sid.0,
                    "requestedByUserId": "teammate-denied",
                    "target": target,
                }),
            )
            .unwrap();
        assert_eq!(denied_create["error"], "grant_denied");

        let ok_create = runtime
            .request_preview(
                &VerifiedPrincipal::ConnectedMember {
                    profile_id: ProfileId("cloud-preview".to_string()),
                    user_id: UserId("teammate-ok".to_string()),
                },
                &ws,
                "session/preview-create",
                json!({
                    "sessionId": sid.0,
                    "requestedByUserId": "teammate-ok",
                    "target": target,
                }),
            )
            .unwrap();
        assert_eq!(ok_create["success"], true);
        assert_eq!(ok_create["connection"]["status"], "active");

        // Confirm `verify-session-access` received `localProjectId` and Loro doc + push sink updated.
        assert!(
            backend.control.access_checks.lock().iter().all(|c| c
                .local_project_id
                .as_ref()
                .map(|p| p.0.as_str())
                == Some("proj-shared-1"))
        );
        let stored_preview = hub.session_preview(&ws, &sid.0, None).unwrap();
        assert_eq!(stored_preview["connection"]["status"], "active");
        assert!(
            push_sink
                .rooms
                .lock()
                .iter()
                .any(|(w, r)| w == &ws.0 && *r == DataPlaneRoom::Meta)
        );

        // 3. `ConnectedMember` stopProcess requires proof, validates proof via backend, and forwards `ownedRootPids` from session PTY.
        let term = pty
            .open_terminal(TerminalOpenSpec {
                session_id: sid.clone(),
                cwd: dir.path().to_path_buf(),
                shell_program: "/bin/sh".to_string(),
                shell_args: vec!["-c".to_string(), "sleep 30".to_string()],
                env: BTreeMap::new(),
                env_remove: Vec::new(),
                cols: 80,
                rows: 24,
            })
            .unwrap();
        let expected_pty_pids = pty.list_session_terminal_pids(&sid);
        assert!(!expected_pty_pids.is_empty());

        let stop_no_proof = runtime
            .request_preview(
                &VerifiedPrincipal::ConnectedMember {
                    profile_id: ProfileId("cloud-preview".to_string()),
                    user_id: UserId("teammate-ok".to_string()),
                },
                &ws,
                "session/preview-revoke",
                json!({
                    "sessionId": sid.0,
                    "requestedByUserId": "teammate-ok",
                    "stopProcess": true,
                }),
            )
            .unwrap();
        assert_eq!(stop_no_proof["error"], "grant_denied");

        let stop_bad_proof = runtime
            .request_preview(
                &VerifiedPrincipal::ConnectedMember {
                    profile_id: ProfileId("cloud-preview".to_string()),
                    user_id: UserId("teammate-ok".to_string()),
                },
                &ws,
                "session/preview-revoke",
                json!({
                    "sessionId": sid.0,
                    "requestedByUserId": "teammate-ok",
                    "stopProcess": true,
                    "proof": {
                        "runtimeNonce": "nonce-test-1",
                        "requestId": "req-bad",
                        "requestToken": "bad-tok",
                    },
                }),
            )
            .unwrap();
        assert_eq!(stop_bad_proof["error"], "grant_denied");
        assert_eq!(backend.control.verify_calls.lock().len(), 1);

        // Crash test setup: re-create active preview, then crash the worker mid-call.
        backend
            .control
            .accept_proof
            .store(true, AtomicOrdering::SeqCst);
        let crash_err = runtime
            .request_preview(
                &VerifiedPrincipal::LocalHost {
                    caller_pid: None,
                    account_id: Some(UserId("alice".to_string())),
                },
                &ws,
                "session/preview-status",
                json!({
                    "sessionId": sid.0,
                    "mode": "crash",
                }),
            )
            .unwrap_err();
        assert!(
            crash_err
                .message
                .contains("simulated worker stderr crash line"),
            "expected stderr tail in diagnostic error, got: {}",
            crash_err.message
        );

        // Wait briefly for reader teardown to persist `runtime_lost` state.
        let mut recovered_lost = false;
        for _ in 0..40 {
            let p = hub.session_preview(&ws, &sid.0, None).unwrap();
            if p["connection"]["closedReason"] == "runtime_lost" {
                recovered_lost = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(
            recovered_lost,
            "worker crash should mark active session runtime_lost"
        );

        // Auto-relaunch works on the next call after crash!
        let relaunched = runtime
            .request_preview(
                &VerifiedPrincipal::LocalHost {
                    caller_pid: None,
                    account_id: Some(UserId("alice".to_string())),
                },
                &ws,
                "session/preview-create",
                json!({
                    "sessionId": sid.0,
                    "requestedByUserId": "alice",
                    "target": target,
                }),
            )
            .unwrap();
        assert_eq!(relaunched["success"], true);

        // Clean `worker-idle-exit` auto-retries on the subsequent request.
        let after_idle = runtime
            .request_preview(
                &VerifiedPrincipal::LocalHost {
                    caller_pid: None,
                    account_id: Some(UserId("alice".to_string())),
                },
                &ws,
                "session/preview-status",
                json!({
                    "sessionId": sid.0,
                    "mode": "idle-exit",
                }),
            )
            .unwrap();
        assert_eq!(after_idle["success"], true);

        // Valid `stopProcess` proof sends `ownedRootPids` containing the session PTY PID.
        let stop_valid = runtime
            .request_preview(
                &VerifiedPrincipal::ConnectedMember {
                    profile_id: ProfileId("cloud-preview".to_string()),
                    user_id: UserId("teammate-ok".to_string()),
                },
                &ws,
                "session/preview-revoke",
                json!({
                    "sessionId": sid.0,
                    "requestedByUserId": "teammate-ok",
                    "stopProcess": true,
                    "proof": {
                        "runtimeNonce": "nonce-test-1",
                        "requestId": "req-good",
                        "requestToken": "good-tok",
                    },
                }),
            )
            .unwrap();
        assert_eq!(stop_valid["success"], true);
        let calls_raw = std::fs::read_to_string(&log_path).unwrap();
        let last_revoke: Value = calls_raw
            .lines()
            .filter_map(|l| serde_json::from_str::<Value>(l).ok())
            .rfind(|v| {
                v["method"] == "session/preview-revoke" && v["params"]["stopProcess"] == true
            })
            .expect("logged revoke frame");
        let sent_pids: Vec<u32> = last_revoke["ownedRootPids"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_u64().map(|n| n as u32))
            .collect();
        for pid in &expected_pty_pids {
            assert!(
                sent_pids.contains(pid),
                "missing PTY root pid {pid} in {sent_pids:?}"
            );
        }

        // Re-activate then archive session -> sends `session/preview-cleanup` and closes state.
        drop(
            runtime
                .request_preview(
                    &VerifiedPrincipal::LocalHost {
                        caller_pid: None,
                        account_id: Some(UserId("alice".to_string())),
                    },
                    &ws,
                    "session/preview-create",
                    json!({
                        "sessionId": sid.0,
                        "requestedByUserId": "alice",
                        "target": target,
                    }),
                )
                .unwrap(),
        );
        runtime.archive_single_session(&ws, &sid).await.unwrap();
        let after_archive = hub.session_preview(&ws, &sid.0, None).unwrap();
        assert_eq!(after_archive["connection"]["status"], "closed");
        assert_eq!(after_archive["connection"]["closedReason"], "session_ended");

        drop(pty.close_terminal(&term.terminal_id));
        runtime.preview_worker.shutdown();
    }

    #[test]
    fn has_ready_cached_node_requires_binary_npx_and_marker() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!has_ready_cached_node(dir.path()));

        let sha = expected_node_sha().expect("supported test platform sha");
        let runtime_dir = dir.path().join("runtimes/node").join(sha);
        let node = runtime_dir.join(if cfg!(windows) {
            "node.exe"
        } else {
            "bin/node"
        });
        let npx = node.with_file_name(if cfg!(windows) {
            "node_modules/npm/bin/npx-cli.js"
        } else {
            "../lib/node_modules/npm/bin/npx-cli.js"
        });
        std::fs::create_dir_all(node.parent().unwrap()).unwrap();
        std::fs::create_dir_all(npx.parent().unwrap()).unwrap();
        std::fs::write(&node, b"node").unwrap();
        assert!(!has_ready_cached_node(dir.path()));

        std::fs::write(&npx, b"npx").unwrap();
        assert!(!has_ready_cached_node(dir.path()));

        std::fs::write(runtime_dir.join(".lody-ready"), sha).unwrap();
        assert!(has_ready_cached_node(dir.path()));
    }

    #[test]
    fn normalize_loopback_target_rejects_invalid_scheme_host_and_path() {
        let base = PreviewCandidateRecord {
            session_id: SessionId("s1".to_string()),
            protocol: "http".to_string(),
            host: "127.0.0.1".to_string(),
            port: 3000,
            path: None,
            dev_server_type: None,
            command: None,
            cwd: None,
            pid: None,
            status: None,
            reported_at_ms: 1,
        };
        assert_eq!(
            normalize_loopback_target(&base).unwrap(),
            json!({ "protocol": "http", "host": "127.0.0.1", "port": 3000 })
        );
        let ipv6_localhost = PreviewCandidateRecord {
            host: " [::1] ".to_string(),
            path: Some(" /app ".to_string()),
            ..base.clone()
        };
        assert_eq!(
            normalize_loopback_target(&ipv6_localhost).unwrap(),
            json!({ "protocol": "http", "host": "::1", "port": 3000, "path": "/app" })
        );
        let bad_proto = PreviewCandidateRecord {
            protocol: "ws".to_string(),
            ..base.clone()
        };
        assert_eq!(
            normalize_loopback_target(&bad_proto).unwrap_err().code,
            "invalid_protocol"
        );
        let bad_host = PreviewCandidateRecord {
            host: "example.com".to_string(),
            ..base.clone()
        };
        assert_eq!(
            normalize_loopback_target(&bad_host).unwrap_err().code,
            "host_not_loopback"
        );
        let bad_path = PreviewCandidateRecord {
            path: Some("//evil.test".to_string()),
            ..base
        };
        assert_eq!(
            normalize_loopback_target(&bad_path).unwrap_err().code,
            "local_server_unreachable"
        );
    }
}

#[cfg(test)]
#[path = "web_preview_real_worker_tests.rs"]
mod real_worker_tests;
