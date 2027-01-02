pub mod backend;
pub mod scrcpy;
#[cfg(test)]
#[path = "android_emulator_tests.rs"]
mod tests;

use super::device_preview::gateway::DevicePreviewGateway;
use super::device_preview::tunnel::{DeviceTunnelHandle, DeviceTunnelOpener};
use backend::ScrcpyGatewayBackend;
use lody_ports::{ClockPort, PortError, PortErrorKind, PortResult};
use parking_lot::Mutex;
use scrcpy::{
    ANDROID_VIEWER_GRACE_MS, AndroidCaptureBackend, AndroidQuality, ScrcpySession,
    ensure_scrcpy_server,
};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncReadExt as _;
use tokio_util::sync::CancellationToken;

const IDLE_TIMEOUT_MS: u64 = 10 * 60 * 1000;
pub(crate) const ANDROID_COMMAND_TIMEOUT: Duration = Duration::from_secs(15);
const ANDROID_OPEN_TIMEOUT: Duration = Duration::from_secs(30);
const ANDROID_BOOT_TIMEOUT: Duration = Duration::from_secs(180);
const ANDROID_SHUTDOWN_POLL_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_CMD_OUTPUT_BYTES: usize = 1024 * 1024;
const ENVIRONMENT_MESSAGE: &str =
    "Check the Android SDK, configured AVDs, and ADB access on this machine.";

#[derive(Debug, Clone)]
pub struct AndroidDeviceInfo {
    pub id: String,
    pub name: String,
    pub runtime: String,
    pub device_type: String,
    pub state: String,
    pub available: bool,
    pub unavailable_reason: Option<String>,
}

pub fn is_valid_avd_name(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 200
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

pub fn parse_avd_names(raw: &str) -> PortResult<Vec<String>> {
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    for line in raw.lines() {
        let name = line.trim();
        if name.is_empty() {
            continue;
        }
        if !is_valid_avd_name(name) {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "Invalid AVD catalog",
            ));
        }
        if seen.insert(name.to_string()) {
            out.push(name.to_string());
        }
    }
    Ok(out)
}

pub fn match_avd_serial(name: &str, running: &[(String, String)]) -> PortResult<Option<String>> {
    let matches: Vec<&str> = running
        .iter()
        .filter(|(n, _)| n == name)
        .map(|(_, s)| s.as_str())
        .collect();
    if matches.len() > 1 {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "Multiple running instances of this AVD",
        ));
    }
    Ok(matches.first().map(|s| (*s).to_string()))
}

pub(crate) fn find_android_tool_with_env(
    binary: &str,
    sdk_subdir: &str,
    home: Option<&Path>,
    android_home: Option<&str>,
    android_sdk_root: Option<&str>,
    local_app_data: Option<&str>,
    path_env: Option<&str>,
) -> Option<PathBuf> {
    let ext = if cfg!(target_os = "windows") {
        ".exe"
    } else {
        ""
    };
    let file_name = format!("{binary}{ext}");

    let mut roots: Vec<PathBuf> = Vec::new();
    if let Some(v) = android_home.filter(|s| !s.is_empty()) {
        roots.push(PathBuf::from(v));
    }
    if let Some(v) = android_sdk_root.filter(|s| !s.is_empty()) {
        roots.push(PathBuf::from(v));
    }
    if let Some(h) = home {
        roots.push(h.join("Library").join("Android").join("sdk"));
        roots.push(h.join("Android").join("Sdk"));
    }
    if let Some(v) = local_app_data.filter(|s| !s.is_empty()) {
        roots.push(PathBuf::from(v).join("Android").join("Sdk"));
    }

    for root in roots {
        let cand = root.join(sdk_subdir).join(&file_name);
        if cand.is_file() {
            return Some(cand);
        }
    }
    if let Some(path_str) = path_env {
        for dir in std::env::split_paths(path_str) {
            if dir.as_os_str().is_empty() {
                continue;
            }
            let cand = dir.join(&file_name);
            if cand.is_file() {
                return Some(cand);
            }
        }
    }
    None
}

fn find_android_tool(binary: &str, sdk_subdir: &str) -> Option<PathBuf> {
    let home = lody_env::home_dir();
    let android_home = lody_env::env_var_trimmed("ANDROID_HOME");
    let android_sdk_root = lody_env::env_var_trimmed("ANDROID_SDK_ROOT");
    let local_app_data = lody_env::env_var_trimmed("LOCALAPPDATA");
    let path_env = lody_env::env_var_trimmed("PATH");
    find_android_tool_with_env(
        binary,
        sdk_subdir,
        home.as_deref(),
        android_home.as_deref(),
        android_sdk_root.as_deref(),
        local_app_data.as_deref(),
        path_env.as_deref(),
    )
}

pub(crate) async fn run_stdout_timeout(
    program: &Path,
    args: &[&str],
    timeout: Duration,
) -> PortResult<String> {
    let mut cmd = tokio::process::Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = cmd
        .spawn()
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, format!("spawn failed: {e}")))?;
    let mut stdout = child.stdout.take();
    let mut stderr = child.stderr.take();
    let timed = tokio::time::timeout(timeout, async {
        let mut out_buf = Vec::new();
        let read_out = async {
            if let Some(mut s) = stdout.take() {
                let mut chunk = [0u8; 4096];
                loop {
                    match s.read(&mut chunk).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let take = n.min(MAX_CMD_OUTPUT_BYTES.saturating_sub(out_buf.len()));
                            out_buf.extend_from_slice(&chunk[..take]);
                        }
                    }
                }
            }
        };
        let drain_err = async {
            if let Some(mut s) = stderr.take() {
                let mut chunk = [0u8; 4096];
                while matches!(s.read(&mut chunk).await, Ok(n) if n > 0) {}
            }
        };
        tokio::join!(read_out, drain_err);
        let status = child
            .wait()
            .await
            .map_err(|e| PortError::new(PortErrorKind::Unavailable, format!("wait failed: {e}")))?;
        Ok::<_, PortError>((status, out_buf))
    })
    .await;
    let (status, out_buf) = match timed {
        Ok(res) => res?,
        Err(_) => {
            drop(child.kill().await);
            drop(child.wait().await);
            return Err(PortError::new(
                PortErrorKind::Timeout,
                "Android SDK command timed out",
            ));
        }
    };
    if !status.success() {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "Android SDK tool exited with error",
        ));
    }
    Ok(String::from_utf8_lossy(&out_buf).to_string())
}

async fn list_running_avds(adb: &Path, timeout: Duration) -> PortResult<Vec<(String, String)>> {
    let out = run_stdout_timeout(adb, &["devices"], timeout).await?;
    let mut running = Vec::new();
    for line in out.lines().skip(1) {
        let mut parts = line.split_whitespace();
        let (Some(serial), Some("device")) = (parts.next(), parts.next()) else {
            continue;
        };
        if !serial.starts_with("emulator-")
            || !serial["emulator-".len()..]
                .bytes()
                .all(|b| b.is_ascii_digit())
        {
            continue;
        }
        if let Ok(avd_out) =
            run_stdout_timeout(adb, &["-s", serial, "emu", "avd", "name"], timeout).await
            && let Some(first) = avd_out.lines().next().map(str::trim)
            && is_valid_avd_name(first)
        {
            running.push((first.to_string(), serial.to_string()));
        }
    }
    Ok(running)
}

fn spawn_detached_emulator(emu: &Path, avd: &str) -> PortResult<()> {
    let mut cmd = tokio::process::Command::new(emu);
    cmd.args(["-avd", avd, "-no-window", "-no-audio"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(false);
    #[cfg(unix)]
    cmd.process_group(0);
    #[cfg(windows)]
    cmd.creation_flags(0x0000_0200 | 0x0000_0008);
    let mut child = cmd
        .spawn()
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, format!("launch emulator: {e}")))?;
    lody_task_scope::spawn_named("runtime.android_emulator_reap", async move {
        drop(child.wait().await);
    });
    Ok(())
}

pub struct AndroidOpenedCapture {
    pub backend: Arc<dyn AndroidCaptureBackend>,
    pub is_closed: Arc<dyn Fn() -> bool + Send + Sync>,
}

/// Process-boundary abstraction so tests can inject fake SDK / scrcpy hosts.
#[async_trait::async_trait]
pub trait AndroidEmulatorHostOps: Send + Sync {
    async fn list_devices(&self) -> PortResult<Vec<AndroidDeviceInfo>>;
    async fn boot_device(&self, name: &str) -> PortResult<()>;
    async fn shutdown_device(&self, name: &str) -> PortResult<()>;
    async fn ensure_scrcpy(&self, data_dir: &Path, runtime_base_url: &str) -> PortResult<PathBuf>;
    async fn open_capture(
        &self,
        scrcpy_jar: &Path,
        name: &str,
        quality: AndroidQuality,
    ) -> PortResult<AndroidOpenedCapture>;
}

pub struct RealAndroidEmulatorHostOps;

#[async_trait::async_trait]
impl AndroidEmulatorHostOps for RealAndroidEmulatorHostOps {
    async fn list_devices(&self) -> PortResult<Vec<AndroidDeviceInfo>> {
        let adb = find_android_tool("adb", "platform-tools").ok_or_else(|| {
            PortError::new(PortErrorKind::Unavailable, "Android SDK adb is missing")
        })?;
        let emu = find_android_tool("emulator", "emulator").ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "Android SDK emulator is missing",
            )
        })?;
        let raw_avds = run_stdout_timeout(&emu, &["-list-avds"], ANDROID_COMMAND_TIMEOUT).await?;
        let names = parse_avd_names(&raw_avds)?;
        let running = list_running_avds(&adb, ANDROID_COMMAND_TIMEOUT).await?;
        Ok(names
            .into_iter()
            .map(|name| {
                let count = running.iter().filter(|(n, _)| n == &name).count();
                AndroidDeviceInfo {
                    id: name.clone(),
                    name,
                    runtime: "Android".to_string(),
                    device_type: "AVD".to_string(),
                    state: if count > 0 {
                        "Booted".to_string()
                    } else {
                        "Shutdown".to_string()
                    },
                    available: count <= 1,
                    unavailable_reason: (count > 1)
                        .then(|| "Multiple running instances".to_string()),
                }
            })
            .collect())
    }

    async fn boot_device(&self, name: &str) -> PortResult<()> {
        let adb = find_android_tool("adb", "platform-tools").ok_or_else(|| {
            PortError::new(PortErrorKind::Unavailable, "Android SDK adb is missing")
        })?;
        let emu = find_android_tool("emulator", "emulator").ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "Android SDK emulator is missing",
            )
        })?;
        let raw_avds = run_stdout_timeout(&emu, &["-list-avds"], ANDROID_COMMAND_TIMEOUT).await?;
        let names = parse_avd_names(&raw_avds)?;
        if !names.iter().any(|n| n == name) {
            return Err(PortError::new(PortErrorKind::NotFound, "Unknown AVD"));
        }
        let running = list_running_avds(&adb, ANDROID_COMMAND_TIMEOUT).await?;
        if match_avd_serial(name, &running)?.is_none() {
            spawn_detached_emulator(&emu, name)?;
        }

        // Poll until sys.boot_completed == "1" (up to 180s total, 15s per command).
        tokio::time::timeout(ANDROID_BOOT_TIMEOUT, async {
            loop {
                let running = list_running_avds(&adb, ANDROID_COMMAND_TIMEOUT).await?;
                if let Some(serial) = match_avd_serial(name, &running)? {
                    let prop = run_stdout_timeout(
                        &adb,
                        &["-s", &serial, "shell", "getprop", "sys.boot_completed"],
                        ANDROID_COMMAND_TIMEOUT,
                    )
                    .await?;
                    if prop.trim() == "1" {
                        return Ok(());
                    }
                }
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        })
        .await
        .map_err(|_| {
            PortError::new(
                PortErrorKind::Timeout,
                "Timed out waiting for Android emulator boot.",
            )
        })?
    }

    async fn shutdown_device(&self, name: &str) -> PortResult<()> {
        let adb = find_android_tool("adb", "platform-tools").ok_or_else(|| {
            PortError::new(PortErrorKind::Unavailable, "Android SDK adb is missing")
        })?;
        let running = list_running_avds(&adb, ANDROID_COMMAND_TIMEOUT).await?;
        let Some(serial) = match_avd_serial(name, &running)? else {
            return Ok(());
        };
        if !serial.starts_with("emulator-") {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "Refusing to shut down non-emulator target",
            ));
        }
        run_stdout_timeout(
            &adb,
            &["-s", &serial, "emu", "kill"],
            ANDROID_COMMAND_TIMEOUT,
        )
        .await?;

        drop(
            tokio::time::timeout(ANDROID_SHUTDOWN_POLL_TIMEOUT, async {
                loop {
                    let gone = list_running_avds(&adb, ANDROID_COMMAND_TIMEOUT)
                        .await
                        .and_then(|r| match_avd_serial(name, &r))
                        .is_ok_and(|s| s.is_none());
                    if gone {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(300)).await;
                }
            })
            .await,
        );
        Ok(())
    }

    async fn ensure_scrcpy(&self, data_dir: &Path, runtime_base_url: &str) -> PortResult<PathBuf> {
        ensure_scrcpy_server(data_dir, runtime_base_url).await
    }

    async fn open_capture(
        &self,
        scrcpy_jar: &Path,
        name: &str,
        quality: AndroidQuality,
    ) -> PortResult<AndroidOpenedCapture> {
        tokio::time::timeout(ANDROID_OPEN_TIMEOUT, async {
            let adb = find_android_tool("adb", "platform-tools").ok_or_else(|| {
                PortError::new(PortErrorKind::Unavailable, "Android SDK adb is missing")
            })?;
            let running = list_running_avds(&adb, ANDROID_COMMAND_TIMEOUT).await?;
            let serial = match_avd_serial(name, &running)?.ok_or_else(|| {
                PortError::new(PortErrorKind::Unavailable, "Selected AVD is not running")
            })?;

            let session = ScrcpySession::start(adb, scrcpy_jar, serial, quality).await?;
            let sess_flag = Arc::clone(&session);
            Ok(AndroidOpenedCapture {
                backend: session,
                is_closed: Arc::new(move || sess_flag.is_closed()),
            })
        })
        .await
        .map_err(|_| {
            PortError::new(
                PortErrorKind::Timeout,
                "Timed out opening Android emulator stream.",
            )
        })?
    }
}

#[derive(Default)]
struct LeaseTable {
    /// Keyed by exact case-sensitive AVD name -> `(owner_key, operation_id)`.
    leases: BTreeMap<String, (String, String)>,
}

impl LeaseTable {
    fn occupancy(&self, id: &str, owner: &str) -> &'static str {
        match self.leases.get(id) {
            None => "available",
            Some((o, _)) if o == owner => "this-session",
            Some(_) => "other-session",
        }
    }

    fn acquire(&mut self, id: String, owner: String, op_id: String) -> bool {
        if self.leases.contains_key(&id) {
            return false;
        }
        self.leases.insert(id, (owner, op_id));
        true
    }

    fn owns(&self, id: &str, owner: &str, op_id: &str) -> bool {
        self.leases
            .get(id)
            .is_some_and(|(o, op)| o == owner && op == op_id)
    }

    fn release(&mut self, id: &str, owner: &str, op_id: &str) {
        if self.owns(id, owner, op_id) {
            self.leases.remove(id);
        }
    }
}

#[derive(Debug, Clone)]
struct EndpointState {
    phase: String,
    viewer_url: Option<String>,
    message: Option<String>,
}

struct OpInner {
    phase: String,
    transport: String,
    message: Option<String>,
    quality: Option<AndroidQuality>,
    deadline_ms: u64,
    local_ep: Option<EndpointState>,
    remote_ep: Option<EndpointState>,
    resume: bool,
    shutdown_device: bool,
    shutdown_err: Option<String>,
    viewer_attached: bool,
    gateway_port: Option<u16>,
    gateway_remote_path: Option<String>,
    remote_tunnel: Option<Arc<dyn DeviceTunnelHandle>>,
    remote_tunnel_gen: u64,
}

struct OpHandle {
    operation_id: String,
    session_id: String,
    avd_id: String,
    owner_key: String,
    cancel: CancellationToken,
    viewer_attached_token: CancellationToken,
    done_token: CancellationToken,
    inner: Mutex<OpInner>,
}

impl OpHandle {
    fn is_terminal(&self) -> bool {
        let g = self.inner.lock();
        self.cancel.is_cancelled() || g.phase == "closed" || g.phase == "failed"
    }

    fn snapshot(&self, remote: bool) -> Value {
        let g = self.inner.lock();
        let dead = self.cancel.is_cancelled() || g.phase == "closed" || g.phase == "failed";
        let ep = if remote { &g.remote_ep } else { &g.local_ep };
        let (phase, message, viewer_url) = if g.phase == "ready" && !dead {
            if let Some(e) = ep {
                (e.phase.clone(), e.message.clone(), e.viewer_url.clone())
            } else {
                ("connecting".to_string(), None, None)
            }
        } else {
            (g.phase.clone(), g.message.clone(), None)
        };
        let mut obj = Map::new();
        obj.insert("operationId".into(), json!(self.operation_id));
        obj.insert("id".into(), json!(self.avd_id));
        obj.insert("phase".into(), json!(phase));
        obj.insert(
            "transport".into(),
            json!(if remote { "remote" } else { "local" }),
        );
        if let Some(u) = viewer_url
            && !dead
        {
            obj.insert("viewerUrl".into(), json!(u));
        }
        if let Some(m) = message {
            obj.insert("message".into(), json!(m));
        }
        Value::Object(obj)
    }
}

type SessionOpsMap = BTreeMap<(String, String), BTreeMap<String, Arc<OpHandle>>>;

pub struct AndroidEmulatorManager {
    data_dir: PathBuf,
    runtime_base_url: String,
    host_ops: Arc<dyn AndroidEmulatorHostOps>,
    clock: Arc<dyn ClockPort>,
    tunnel_opener: Arc<dyn DeviceTunnelOpener>,
    leases: Arc<Mutex<LeaseTable>>,
    ops: Mutex<SessionOpsMap>,
}

impl AndroidEmulatorManager {
    pub fn new(
        data_dir: PathBuf,
        runtime_base_url: String,
        host_ops: Arc<dyn AndroidEmulatorHostOps>,
        clock: Arc<dyn ClockPort>,
        tunnel_opener: Arc<dyn DeviceTunnelOpener>,
    ) -> Self {
        Self {
            data_dir,
            runtime_base_url,
            host_ops,
            clock,
            tunnel_opener,
            leases: Arc::new(Mutex::new(LeaseTable::default())),
            ops: Mutex::new(BTreeMap::new()),
        }
    }

    pub fn new_real(
        data_dir: PathBuf,
        runtime_base_url: String,
        clock: Arc<dyn ClockPort>,
        tunnel_opener: Arc<dyn DeviceTunnelOpener>,
    ) -> Self {
        Self::new(
            data_dir,
            runtime_base_url,
            Arc::new(RealAndroidEmulatorHostOps),
            clock,
            tunnel_opener,
        )
    }

    fn err_resp(
        session_id: &str,
        code: &str,
        message: Option<&str>,
        preview: Option<Value>,
    ) -> Value {
        let mut obj = Map::new();
        obj.insert("type".into(), json!("android-emulator/control_response"));
        obj.insert("sessionId".into(), json!(session_id));
        obj.insert("success".into(), json!(false));
        obj.insert("error".into(), json!(code));
        if let Some(m) = message {
            obj.insert("message".into(), json!(m));
        }
        if let Some(p) = preview {
            obj.insert("preview".into(), p);
        }
        Value::Object(obj)
    }

    fn find_op(
        &self,
        workspace_id: &str,
        session_id: &str,
        operation_id: Option<&str>,
    ) -> Option<Arc<OpHandle>> {
        let ops = self.ops.lock();
        let session_ops = ops.get(&(workspace_id.to_string(), session_id.to_string()))?;
        if let Some(op_id) = operation_id {
            return session_ops
                .values()
                .find(|op| op.operation_id == op_id)
                .cloned();
        }
        let mut active = None;
        let mut idle = None;
        let mut latest = None;
        for op in session_ops.values() {
            latest = Some(Arc::clone(op));
            if !op.is_terminal() {
                active = Some(Arc::clone(op));
            } else if op.inner.lock().resume {
                idle = Some(Arc::clone(op));
            }
        }
        active.or(idle).or(latest)
    }

    pub async fn control(
        &self,
        workspace_id: &str,
        session_id: &str,
        command: &Value,
        remote: bool,
        from_agent: bool,
    ) -> PortResult<Value> {
        let Some(cmd_obj) = command.as_object() else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "command must be an object",
            ));
        };
        let action = cmd_obj
            .get("action")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "command.action is required")
            })?;
        let owner_key = json!([workspace_id, session_id]).to_string();

        match action {
            "list" => {
                if cmd_obj.len() != 1 {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "list does not accept extra fields",
                    ));
                }
                match self.host_ops.list_devices().await {
                    Ok(devices) => {
                        let leases = self.leases.lock();
                        let list: Vec<Value> = devices
                            .into_iter()
                            .map(|d| {
                                let occ = leases.occupancy(&d.id, &owner_key);
                                let mut m = Map::new();
                                m.insert("id".into(), json!(d.id));
                                m.insert("name".into(), json!(d.name));
                                m.insert("runtime".into(), json!(d.runtime));
                                m.insert("deviceType".into(), json!(d.device_type));
                                m.insert("state".into(), json!(d.state));
                                m.insert("available".into(), json!(d.available));
                                if let Some(r) = d.unavailable_reason {
                                    m.insert("unavailableReason".into(), json!(r));
                                }
                                m.insert("occupancy".into(), json!(occ));
                                Value::Object(m)
                            })
                            .collect();
                        Ok(json!({
                            "type": "android-emulator/control_response",
                            "sessionId": session_id,
                            "success": true,
                            "devices": list,
                        }))
                    }
                    Err(_) => Ok(Self::err_resp(
                        session_id,
                        "environment",
                        Some(ENVIRONMENT_MESSAGE),
                        None,
                    )),
                }
            }
            "status" => {
                let op_id = cmd_obj.get("operationId").and_then(Value::as_str);
                let op = self.find_op(workspace_id, session_id, op_id);
                if let Some(ref handle) = op
                    && !from_agent
                    && !handle.cancel.is_cancelled()
                {
                    self.attach_viewer(handle, remote, false);
                }
                // Idle-resumable reconnect when status is polled without operationId by a viewer.
                if let Some(ref handle) = op
                    && !from_agent
                    && op_id.is_none()
                    && handle.is_terminal()
                    && handle.inner.lock().resume
                {
                    let q = handle.inner.lock().quality;
                    let mut start_cmd = Map::new();
                    start_cmd.insert("action".into(), json!("start"));
                    start_cmd.insert("id".into(), json!(handle.avd_id));
                    if let Some(q_val) = q {
                        let q_str = match q_val {
                            AndroidQuality::Saver => "saver",
                            AndroidQuality::Balanced => "balanced",
                            AndroidQuality::Clear => "clear",
                        };
                        start_cmd.insert("quality".into(), json!(q_str));
                    }
                    return self
                        .start_avd(
                            workspace_id,
                            session_id,
                            &owner_key,
                            &Value::Object(start_cmd),
                            remote,
                            false,
                        )
                        .await;
                }
                let mut resp = Map::new();
                resp.insert("type".into(), json!("android-emulator/control_response"));
                resp.insert("sessionId".into(), json!(session_id));
                resp.insert("success".into(), json!(true));
                if let Some(handle) = op {
                    let plane = if from_agent {
                        handle.inner.lock().transport == "remote"
                    } else {
                        remote
                    };
                    resp.insert("preview".into(), handle.snapshot(plane));
                }
                Ok(Value::Object(resp))
            }
            "stop" => {
                let op_id = cmd_obj
                    .get("operationId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty() && s.len() <= 200)
                    .ok_or_else(|| {
                        PortError::new(PortErrorKind::InvalidInput, "operationId is required")
                    })?;
                let shutdown_device = cmd_obj
                    .get("shutdownDevice")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if shutdown_device && from_agent {
                    return Ok(Self::err_resp(
                        session_id,
                        "denied",
                        Some("Agents cannot shut down simulators or emulators."),
                        None,
                    ));
                }
                let Some(op) = self.find_op(workspace_id, session_id, Some(op_id)) else {
                    return Ok(json!({
                        "type": "android-emulator/control_response",
                        "sessionId": session_id,
                        "success": true,
                    }));
                };
                {
                    let mut g = op.inner.lock();
                    g.resume = false;
                    if shutdown_device {
                        g.shutdown_device = true;
                    }
                }
                op.cancel.cancel();
                op.viewer_attached_token.cancel();
                drop(
                    tokio::time::timeout(Duration::from_secs(35), op.done_token.cancelled()).await,
                );
                let plane = if from_agent {
                    op.inner.lock().transport == "remote"
                } else {
                    remote
                };
                let snap = op.snapshot(plane);
                let shutdown_err = op.inner.lock().shutdown_err.clone();
                if let Some(err_msg) = shutdown_err {
                    Ok(Self::err_resp(
                        session_id,
                        "failed",
                        Some(&err_msg),
                        Some(snap),
                    ))
                } else {
                    Ok(json!({
                        "type": "android-emulator/control_response",
                        "sessionId": session_id,
                        "success": true,
                        "preview": snap,
                    }))
                }
            }
            "start" => {
                self.start_avd(
                    workspace_id,
                    session_id,
                    &owner_key,
                    command,
                    remote,
                    from_agent,
                )
                .await
            }
            other => Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("Unknown Android emulator action '{other}'"),
            )),
        }
    }

    async fn start_avd(
        &self,
        workspace_id: &str,
        session_id: &str,
        owner_key: &str,
        command: &Value,
        remote: bool,
        from_agent: bool,
    ) -> PortResult<Value> {
        let avd_id = command
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| is_valid_avd_name(s))
            .ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "valid AVD id is required")
            })?;
        let requested_quality = match command.get("quality") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => Some(AndroidQuality::parse(s).ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "invalid quality preset")
            })?),
            Some(_) => {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "invalid quality preset",
                ));
            }
        };
        let key = (workspace_id.to_string(), session_id.to_string());

        let existing = self
            .ops
            .lock()
            .get(&key)
            .and_then(|m| m.get(avd_id))
            .cloned();
        if let Some(cur) = existing {
            let cur_q = cur.inner.lock().quality;
            let same_quality = requested_quality.is_none() || cur_q == requested_quality;
            if !cur.cancel.is_cancelled() && same_quality {
                if !from_agent {
                    self.attach_viewer(&cur, remote, true);
                }
                let plane = if from_agent {
                    cur.inner.lock().transport == "remote"
                } else {
                    remote
                };
                return Ok(json!({
                    "type": "android-emulator/control_response",
                    "sessionId": session_id,
                    "success": true,
                    "preview": cur.snapshot(plane),
                }));
            }
            // Replacing capture (e.g. quality tier change) joins previous teardown before re-acquiring.
            cur.inner.lock().resume = false;
            cur.cancel.cancel();
            cur.viewer_attached_token.cancel();
            drop(tokio::time::timeout(Duration::from_secs(15), cur.done_token.cancelled()).await);
        }

        let operation_id = uuid::Uuid::new_v4().to_string();
        if !self.leases.lock().acquire(
            avd_id.to_string(),
            owner_key.to_string(),
            operation_id.clone(),
        ) {
            return Ok(Self::err_resp(
                session_id,
                "occupied",
                Some("Another session is controlling this simulator."),
                None,
            ));
        }

        let effective_quality = if from_agent {
            requested_quality
        } else {
            Some(requested_quality.unwrap_or(if remote {
                AndroidQuality::Balanced
            } else {
                AndroidQuality::Clear
            }))
        };
        let viewer_attached_token = CancellationToken::new();
        if !from_agent {
            viewer_attached_token.cancel();
        }
        let handle = Arc::new(OpHandle {
            operation_id,
            session_id: session_id.to_string(),
            avd_id: avd_id.to_string(),
            owner_key: owner_key.to_string(),
            cancel: CancellationToken::new(),
            viewer_attached_token,
            done_token: CancellationToken::new(),
            inner: Mutex::new(OpInner {
                phase: "preparing".to_string(),
                transport: if remote { "remote" } else { "local" }.to_string(),
                message: None,
                quality: effective_quality,
                deadline_ms: self
                    .clock
                    .now_monotonic_ms()
                    .as_u64()
                    .saturating_add(IDLE_TIMEOUT_MS),
                local_ep: (!from_agent && !remote).then(|| EndpointState {
                    phase: "connecting".to_string(),
                    viewer_url: None,
                    message: None,
                }),
                remote_ep: (!from_agent && remote).then(|| EndpointState {
                    phase: "connecting".to_string(),
                    viewer_url: None,
                    message: None,
                }),
                resume: false,
                shutdown_device: false,
                shutdown_err: None,
                viewer_attached: !from_agent,
                gateway_port: None,
                gateway_remote_path: None,
                remote_tunnel: None,
                remote_tunnel_gen: 0,
            }),
        });
        self.ops
            .lock()
            .entry(key)
            .or_default()
            .insert(avd_id.to_string(), Arc::clone(&handle));

        let snap = handle.snapshot(remote);
        self.spawn_operation(Arc::clone(&handle));
        Ok(json!({
            "type": "android-emulator/control_response",
            "sessionId": session_id,
            "success": true,
            "preview": snap,
        }))
    }

    fn attach_viewer(&self, handle: &Arc<OpHandle>, remote: bool, retry_failed: bool) {
        let mut launch_remote: Option<(u16, String, u64)> = None;
        {
            let mut g = handle.inner.lock();
            if g.quality.is_none() {
                g.quality = Some(if remote {
                    AndroidQuality::Balanced
                } else {
                    AndroidQuality::Clear
                });
            }
            if !g.viewer_attached {
                g.viewer_attached = true;
                g.transport = if remote { "remote" } else { "local" }.to_string();
            }
            if remote {
                let need_new = match g.remote_ep.as_ref() {
                    None => true,
                    Some(ep) => retry_failed && ep.phase == "failed",
                };
                if need_new {
                    g.remote_tunnel_gen = g.remote_tunnel_gen.wrapping_add(1);
                    let tunnel_gen = g.remote_tunnel_gen;
                    g.remote_ep = Some(EndpointState {
                        phase: "connecting".to_string(),
                        viewer_url: None,
                        message: None,
                    });
                    if let (Some(port), Some(path)) =
                        (g.gateway_port, g.gateway_remote_path.clone())
                    {
                        launch_remote = Some((port, path, tunnel_gen));
                    }
                }
            } else if g.local_ep.is_none() {
                let local_url = g.gateway_port.map(|port| {
                    let path = g
                        .gateway_remote_path
                        .as_deref()
                        .and_then(|rp| rp.strip_suffix("remote/"))
                        .unwrap_or("/");
                    format!("http://127.0.0.1:{port}{path}")
                });
                g.local_ep = Some(EndpointState {
                    phase: if local_url.is_some() {
                        "ready".to_string()
                    } else {
                        "connecting".to_string()
                    },
                    viewer_url: local_url,
                    message: None,
                });
            }
        }
        handle.viewer_attached_token.cancel();
        if let Some((port, path, tunnel_gen)) = launch_remote {
            spawn_remote_tunnel(
                Arc::clone(handle),
                Arc::clone(&self.tunnel_opener),
                self.runtime_base_url.clone(),
                port,
                path,
                tunnel_gen,
            );
        }
    }

    fn spawn_operation(&self, handle: Arc<OpHandle>) {
        let host_ops = Arc::clone(&self.host_ops);
        let clock = Arc::clone(&self.clock);
        let tunnel_opener = Arc::clone(&self.tunnel_opener);
        let leases = Arc::clone(&self.leases);
        let data_dir = self.data_dir.clone();
        let runtime_base_url = self.runtime_base_url.clone();

        lody_task_scope::spawn_named("runtime.android_emulator_preview", async move {
            let mut capture: Option<AndroidOpenedCapture> = None;
            let mut gateway: Option<DevicePreviewGateway> = None;

            let run_res: PortResult<()> = async {
                let (devs, jar) = tokio::try_join!(
                    host_ops.list_devices(),
                    host_ops.ensure_scrcpy(&data_dir, &runtime_base_url)
                )?;
                if handle.cancel.is_cancelled() {
                    return Ok(());
                }
                let Some(dev) = devs.into_iter().find(|d| d.id == handle.avd_id) else {
                    return Err(PortError::new(
                        PortErrorKind::NotFound,
                        "Selected simulator or its runtime is unavailable.",
                    ));
                };
                if !dev.available {
                    return Err(PortError::new(
                        PortErrorKind::NotFound,
                        "Selected simulator or its runtime is unavailable.",
                    ));
                }
                if dev.state != "Booted" {
                    handle.inner.lock().phase = "booting".to_string();
                    tokio::select! {
                        _ = handle.cancel.cancelled() => return Ok(()),
                        res = host_ops.boot_device(&dev.id) => res?,
                    }
                }
                if handle.cancel.is_cancelled() {
                    return Ok(());
                }
                handle.inner.lock().phase = "connecting".to_string();

                // Agent-started previews wait up to 30s after boot for the first viewer to attach.
                if !handle.inner.lock().viewer_attached {
                    tokio::select! {
                        _ = handle.cancel.cancelled() => return Ok(()),
                        _ = handle.viewer_attached_token.cancelled() => {}
                        _ = tokio::time::sleep(Duration::from_millis(ANDROID_VIEWER_GRACE_MS)) => {
                            handle.inner.lock().resume = true;
                            handle.cancel.cancel();
                            return Ok(());
                        }
                    }
                }
                if handle.cancel.is_cancelled() {
                    return Ok(());
                }

                let quality = handle
                    .inner
                    .lock()
                    .quality
                    .unwrap_or(AndroidQuality::Balanced);
                let opened = tokio::select! {
                    _ = handle.cancel.cancelled() => return Ok(()),
                    res = host_ops.open_capture(&jar, &dev.id, quality) => res?,
                };
                let backend = Arc::clone(&opened.backend);
                capture = Some(opened);

                let h_active = Arc::clone(&handle);
                let l_active = Arc::clone(&leases);
                let c_active = Arc::clone(&clock);
                let active_fn = Arc::new(move || {
                    !h_active.cancel.is_cancelled()
                        && c_active.now_monotonic_ms().as_u64() < h_active.inner.lock().deadline_ms
                        && l_active.lock().owns(
                            &h_active.avd_id,
                            &h_active.owner_key,
                            &h_active.operation_id,
                        )
                });
                let h_renew = Arc::clone(&handle);
                let c_renew = Arc::clone(&clock);
                let renew_fn = Arc::new(move || {
                    let tunnel_opt = {
                        let mut g = h_renew.inner.lock();
                        g.deadline_ms = c_renew
                            .now_monotonic_ms()
                            .as_u64()
                            .saturating_add(IDLE_TIMEOUT_MS);
                        g.remote_tunnel.clone()
                    };
                    if let Some(t) = tunnel_opt {
                        t.renew();
                    }
                });

                let gw_backend = Arc::new(ScrcpyGatewayBackend::new(backend));
                let gw = DevicePreviewGateway::start(
                    handle.operation_id.clone(),
                    gw_backend,
                    active_fn,
                    renew_fn,
                    Arc::clone(&clock),
                )
                .await?;
                let local_url = format!("http://127.0.0.1:{}{}", gw.port, gw.path);
                let gw_port = gw.port;
                let gw_remote_path = gw.remote_path.clone();
                gateway = Some(gw);

                let remote_launch = {
                    let mut g = handle.inner.lock();
                    g.gateway_port = Some(gw_port);
                    g.gateway_remote_path = Some(gw_remote_path.clone());
                    if let Some(ep) = g.local_ep.as_mut() {
                        ep.phase = "ready".to_string();
                        ep.viewer_url = Some(local_url);
                    }
                    g.phase = "ready".to_string();
                    g.deadline_ms = clock
                        .now_monotonic_ms()
                        .as_u64()
                        .saturating_add(IDLE_TIMEOUT_MS);
                    if g.remote_ep.is_some() {
                        g.remote_tunnel_gen = g.remote_tunnel_gen.wrapping_add(1);
                        Some(g.remote_tunnel_gen)
                    } else {
                        None
                    }
                };

                if let Some(tunnel_gen) = remote_launch {
                    spawn_remote_tunnel(
                        Arc::clone(&handle),
                        Arc::clone(&tunnel_opener),
                        runtime_base_url.clone(),
                        gw_port,
                        gw_remote_path,
                        tunnel_gen,
                    );
                }

                // Monitor idle expiry, 30s no-viewer grace, and scrcpy capture health.
                let mut tick = tokio::time::interval(Duration::from_secs(1));
                loop {
                    tokio::select! {
                        _ = handle.cancel.cancelled() => break,
                        _ = tick.tick() => {
                            let now_ms = clock.now_monotonic_ms().as_u64();
                            if now_ms >= handle.inner.lock().deadline_ms {
                                handle.cancel.cancel();
                                break;
                            }
                            if let Some(ref gw) = gateway
                                && let Some(no_viewer_ms) = gw.no_viewer_elapsed_ms(now_ms)
                                && no_viewer_ms >= ANDROID_VIEWER_GRACE_MS
                            {
                                handle.inner.lock().resume = true;
                                handle.cancel.cancel();
                                break;
                            }
                            if let Some(ref cap) = capture
                                && (cap.is_closed)()
                            {
                                handle.cancel.cancel();
                                break;
                            }
                        }
                    }
                }
                Ok(())
            }
            .await;

            if let Err(err) = run_res
                && !handle.cancel.is_cancelled()
            {
                let mut g = handle.inner.lock();
                g.phase = "failed".to_string();
                g.message = Some(if err.kind == PortErrorKind::NotFound {
                    "Selected simulator or its runtime is unavailable.".to_string()
                } else {
                    ENVIRONMENT_MESSAGE.to_string()
                });
            }

            // Joined teardown: remote tunnel -> gateway -> scrcpy capture -> optional emu kill -> lease release.
            handle.cancel.cancel();
            let active_tunnel = handle.inner.lock().remote_tunnel.take();
            if let Some(qt) = active_tunnel {
                qt.close().await;
            }
            if let Some(gw) = gateway.take() {
                gw.close().await;
            }
            if let Some(cap) = capture.take() {
                cap.backend.close().await;
            }
            let should_shutdown = {
                let mut g = handle.inner.lock();
                if g.phase != "failed" {
                    g.phase = "closed".to_string();
                }
                if let Some(ep) = g.local_ep.as_mut() {
                    ep.viewer_url = None;
                    ep.phase = "closed".to_string();
                }
                if let Some(ep) = g.remote_ep.as_mut() {
                    ep.viewer_url = None;
                    ep.phase = "closed".to_string();
                }
                g.shutdown_device
            };
            if should_shutdown && let Err(e) = host_ops.shutdown_device(&handle.avd_id).await {
                handle.inner.lock().shutdown_err = Some(if e.message.is_empty() {
                    "Preview stopped, but the simulator could not be shut down.".to_string()
                } else {
                    e.message
                });
            }
            leases
                .lock()
                .release(&handle.avd_id, &handle.owner_key, &handle.operation_id);
            handle.done_token.cancel();
        });
    }

    pub fn close_session(&self, workspace_id: &str, session_id: &str) {
        let removed = self
            .ops
            .lock()
            .remove(&(workspace_id.to_string(), session_id.to_string()));
        if let Some(map) = removed {
            for op in map.into_values() {
                op.inner.lock().resume = false;
                op.cancel.cancel();
                op.viewer_attached_token.cancel();
            }
        }
    }

    pub fn close_all(&self) {
        let all = std::mem::take(&mut *self.ops.lock());
        for (_, map) in all {
            for op in map.into_values() {
                op.inner.lock().resume = false;
                op.cancel.cancel();
                op.viewer_attached_token.cancel();
            }
        }
    }
}

fn spawn_remote_tunnel(
    handle: Arc<OpHandle>,
    tunnel_opener: Arc<dyn DeviceTunnelOpener>,
    runtime_base_url: String,
    port: u16,
    path: String,
    tunnel_gen: u64,
) {
    lody_task_scope::spawn_named("runtime.android_emulator_tunnel", async move {
        let h_closed = Arc::clone(&handle);
        let on_closed: Box<dyn FnOnce() + Send> = Box::new(move || {
            let mut g = h_closed.inner.lock();
            if g.remote_tunnel_gen == tunnel_gen {
                g.remote_tunnel = None;
                if !h_closed.cancel.is_cancelled()
                    && let Some(ep) = g.remote_ep.as_mut()
                {
                    ep.phase = "failed".to_string();
                    ep.viewer_url = None;
                    ep.message = Some(
                        "Simulator preview connection failed. Check network access, then retry."
                            .to_string(),
                    );
                }
            }
        });
        let res = tunnel_opener
            .open_tunnel(
                &handle.session_id,
                port,
                &path,
                &runtime_base_url,
                on_closed,
            )
            .await;
        match res {
            Ok(qt) => {
                let stale = {
                    let mut g = handle.inner.lock();
                    if handle.cancel.is_cancelled() || g.remote_tunnel_gen != tunnel_gen {
                        true
                    } else {
                        let url = qt.viewer_url().to_string();
                        g.remote_tunnel = Some(Arc::clone(&qt));
                        if let Some(ep) = g.remote_ep.as_mut() {
                            ep.phase = "ready".to_string();
                            ep.viewer_url = Some(url);
                            ep.message = None;
                        }
                        false
                    }
                };
                if stale {
                    qt.close().await;
                }
            }
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    operation_id = %handle.operation_id,
                    error = %err,
                    "Android emulator remote tunnel open failed"
                );
                let mut g = handle.inner.lock();
                if g.remote_tunnel_gen == tunnel_gen
                    && !handle.cancel.is_cancelled()
                    && let Some(ep) = g.remote_ep.as_mut()
                {
                    ep.phase = "failed".to_string();
                    ep.viewer_url = None;
                    ep.message = Some(
                        "Simulator preview connection failed. Check network access, then retry."
                            .to_string(),
                    );
                }
            }
        }
    });
}
