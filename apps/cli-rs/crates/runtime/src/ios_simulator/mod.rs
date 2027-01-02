pub mod backend;
pub mod baguette;
pub mod controls;
#[cfg(test)]
#[path = "ios_simulator_tests.rs"]
mod tests;

use crate::app_service::mcp_simulator_runtime::device_preview::gateway::DevicePreviewGateway;
use crate::app_service::mcp_simulator_runtime::device_preview::tunnel::{
    DeviceTunnelHandle, DeviceTunnelOpener,
};
use backend::BaguetteGatewayBackend;
use baguette::{BaguetteProcess, IdleExteriorAsset, ensure_baguette_binary, read_idle_exterior};
use lody_ports::{ClockPort, PortError, PortErrorKind, PortResult};
use parking_lot::Mutex;
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;
use tokio_util::sync::CancellationToken;

const IDLE_TIMEOUT_MS: u64 = 10 * 60 * 1000;
const ENVIRONMENT_MESSAGE: &str =
    "Unable to manage iOS Simulator. Check machine access, Xcode and the installed iOS runtime.";

#[derive(Debug, Clone)]
pub struct IosDeviceInfo {
    pub udid: String,
    pub name: String,
    pub runtime: String,
    pub device_type: String,
    pub state: String,
    pub available: bool,
    pub unavailable_reason: Option<String>,
}

/// Process-boundary abstraction so tests can substitute fake `simctl` / Baguette hosts.
#[async_trait::async_trait]
pub trait IosSimulatorHostOps: Send + Sync {
    fn is_supported_host(&self) -> bool;
    async fn list_devices(&self) -> PortResult<Vec<IosDeviceInfo>>;
    async fn boot_device(&self, udid: &str) -> PortResult<()>;
    async fn shutdown_device(&self, udid: &str) -> PortResult<()>;
    async fn ensure_binary(&self, data_dir: &Path, runtime_base_url: &str) -> PortResult<PathBuf>;
    async fn read_idle_exterior(&self, binary: &Path, udid: &str) -> PortResult<IdleExteriorAsset>;
    async fn start_baguette(&self, binary: &Path) -> PortResult<BaguetteProcess>;
}

pub struct RealIosSimulatorHostOps;

#[async_trait::async_trait]
impl IosSimulatorHostOps for RealIosSimulatorHostOps {
    fn is_supported_host(&self) -> bool {
        cfg!(target_os = "macos")
    }

    async fn list_devices(&self) -> PortResult<Vec<IosDeviceInfo>> {
        if !self.is_supported_host() {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "iOS Simulator requires macOS.",
            ));
        }
        tokio::task::spawn_blocking(list_simctl_devices)
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
    }

    async fn boot_device(&self, udid: &str) -> PortResult<()> {
        let u = udid.to_string();
        tokio::task::spawn_blocking(move || {
            let out = Command::new("/usr/bin/xcrun")
                .args(["simctl", "bootstatus", &u, "-b"])
                .stdin(Stdio::null())
                .output()
                .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
            if out.status.success() {
                Ok(())
            } else {
                Err(PortError::new(
                    PortErrorKind::Unavailable,
                    String::from_utf8_lossy(&out.stderr).trim().to_string(),
                ))
            }
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
    }

    async fn shutdown_device(&self, udid: &str) -> PortResult<()> {
        let u = udid.to_string();
        tokio::task::spawn_blocking(move || {
            let out = Command::new("/usr/bin/xcrun")
                .args(["simctl", "shutdown", &u])
                .stdin(Stdio::null())
                .output()
                .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
            let combined = format!(
                "{}\n{}",
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            );
            if out.status.success()
                || combined
                    .to_ascii_lowercase()
                    .contains("unable to shutdown device in current state: shutdown")
            {
                Ok(())
            } else {
                Err(PortError::new(
                    PortErrorKind::Unavailable,
                    format!(
                        "Unable to shut down simulator (exit {}).",
                        out.status
                            .code()
                            .map_or_else(|| "unknown".into(), |c| c.to_string())
                    ),
                ))
            }
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
    }

    async fn ensure_binary(&self, data_dir: &Path, runtime_base_url: &str) -> PortResult<PathBuf> {
        ensure_baguette_binary(data_dir, runtime_base_url).await
    }

    async fn read_idle_exterior(&self, binary: &Path, udid: &str) -> PortResult<IdleExteriorAsset> {
        read_idle_exterior(binary, udid).await
    }

    async fn start_baguette(&self, binary: &Path) -> PortResult<BaguetteProcess> {
        BaguetteProcess::start(binary).await
    }
}

pub fn parse_simctl_devices_json(raw: &str) -> PortResult<Vec<IosDeviceInfo>> {
    let parsed: Value = serde_json::from_str(raw)
        .map_err(|_| PortError::new(PortErrorKind::Internal, "Failed to parse simctl output."))?;
    let Some(by_rt) = parsed.get("devices").and_then(Value::as_object) else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for (rt_key, list) in by_rt {
        if !rt_key.contains(".iOS-") {
            continue;
        }
        let Some(arr) = list.as_array() else {
            continue;
        };
        let suffix = rt_key.split(".iOS-").nth(1).unwrap_or(rt_key);
        let runtime = format!("iOS {}", suffix.replace('-', "."));
        for item in arr {
            let Some(udid) = item.get("udid").and_then(Value::as_str) else {
                continue;
            };
            if !is_valid_uuid(udid) {
                continue;
            }
            let Some(name) = item.get("name").and_then(Value::as_str) else {
                continue;
            };
            let Some(state) = item.get("state").and_then(Value::as_str) else {
                continue;
            };
            let Some(available) = item.get("isAvailable").and_then(Value::as_bool) else {
                continue;
            };
            let device_type = item
                .get("deviceTypeIdentifier")
                .and_then(Value::as_str)
                .and_then(|s| s.rsplit('.').next())
                .unwrap_or("")
                .replace('-', " ");
            let unavailable_reason = item
                .get("availabilityError")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            out.push(IosDeviceInfo {
                udid: udid.to_string(),
                name: name.to_string(),
                runtime: runtime.clone(),
                device_type,
                state: state.to_string(),
                available,
                unavailable_reason,
            });
        }
    }
    Ok(out)
}

fn list_simctl_devices() -> PortResult<Vec<IosDeviceInfo>> {
    let out = Command::new("/usr/bin/xcrun")
        .args(["simctl", "list", "devices", "--json"])
        .stdin(Stdio::null())
        .output()
        .map_err(|_| {
            PortError::new(
                PortErrorKind::Unavailable,
                "Xcode / xcrun simctl is not available on this machine.",
            )
        })?;
    if !out.status.success() {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "xcrun simctl list devices failed.",
        ));
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    parse_simctl_devices_json(&stdout)
}

pub fn is_valid_uuid(raw: &str) -> bool {
    let b = raw.as_bytes();
    b.len() == 36
        && b.iter().enumerate().all(|(i, &c)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                c == b'-'
            } else {
                c.is_ascii_hexdigit()
            }
        })
}

fn normalize_udid(udid: &str) -> String {
    udid.to_ascii_uppercase()
}

#[derive(Default)]
struct LeaseTable {
    /// Keyed by normalized uppercase UDID -> `(owner_key, operation_id)`.
    leases: BTreeMap<String, (String, String)>,
}

impl LeaseTable {
    fn occupancy(&self, key: &str, owner: &str) -> &'static str {
        match self.leases.get(key) {
            None => "available",
            Some((o, _)) if o == owner => "this-session",
            Some(_) => "other-session",
        }
    }

    fn acquire(&mut self, key: String, owner: String, op_id: String) -> bool {
        if self.leases.contains_key(&key) {
            return false;
        }
        self.leases.insert(key, (owner, op_id));
        true
    }

    fn owns(&self, key: &str, owner: &str, op_id: &str) -> bool {
        self.leases
            .get(key)
            .is_some_and(|(o, id)| o == owner && id == op_id)
    }

    fn release(&mut self, key: &str, owner: &str, op_id: &str) {
        if self.owns(key, owner, op_id) {
            self.leases.remove(key);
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
    deadline_ms: u64,
    local_ep: Option<EndpointState>,
    remote_ep: Option<EndpointState>,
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
    udid: String,
    norm_udid: String,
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
        obj.insert("udid".into(), json!(self.udid));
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

pub struct IosSimulatorManager {
    data_dir: PathBuf,
    runtime_base_url: String,
    host_ops: Arc<dyn IosSimulatorHostOps>,
    clock: Arc<dyn ClockPort>,
    tunnel_opener: Arc<dyn DeviceTunnelOpener>,
    leases: Arc<Mutex<LeaseTable>>,
    /// Keyed by `(workspace_id, session_id)` -> map of `norm_udid` -> `Arc<OpHandle>`.
    ops: Mutex<SessionOpsMap>,
    exteriors: Mutex<BTreeMap<String, IdleExteriorAsset>>,
}

impl IosSimulatorManager {
    pub fn new(
        data_dir: PathBuf,
        runtime_base_url: String,
        host_ops: Arc<dyn IosSimulatorHostOps>,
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
            exteriors: Mutex::new(BTreeMap::new()),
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
            Arc::new(RealIosSimulatorHostOps),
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
        obj.insert("type".into(), json!("ios-simulator/control_response"));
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
        let mut latest = None;
        for op in session_ops.values() {
            latest = Some(Arc::clone(op));
            if !op.is_terminal() {
                active = Some(Arc::clone(op));
            }
        }
        active.or(latest)
    }

    pub async fn control(
        &self,
        workspace_id: &str,
        session_id: &str,
        command: &Value,
        remote: bool,
        from_agent: bool,
    ) -> PortResult<Value> {
        if !self.host_ops.is_supported_host() {
            return Ok(Self::err_resp(
                session_id,
                "unsupported",
                Some("iOS Simulator is only supported on macOS."),
                None,
            ));
        }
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
                                let occ = leases.occupancy(&normalize_udid(&d.udid), &owner_key);
                                let mut m = Map::new();
                                m.insert("udid".into(), json!(d.udid));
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
                            "type": "ios-simulator/control_response",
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
            "exterior" => {
                if from_agent {
                    return Ok(Self::err_resp(session_id, "unsupported", None, None));
                }
                let udid = cmd_obj
                    .get("udid")
                    .and_then(Value::as_str)
                    .filter(|u| is_valid_uuid(u))
                    .ok_or_else(|| {
                        PortError::new(PortErrorKind::InvalidInput, "valid udid is required")
                    })?;
                let norm = normalize_udid(udid);
                let Ok(devices) = self.host_ops.list_devices().await else {
                    return Ok(Self::err_resp(
                        session_id,
                        "failed",
                        Some(ENVIRONMENT_MESSAGE),
                        None,
                    ));
                };
                if !devices.iter().any(|d| normalize_udid(&d.udid) == norm) {
                    return Ok(Self::err_resp(session_id, "unavailable", None, None));
                }
                if let Some(cached) = self.exteriors.lock().get(&norm).cloned() {
                    return Ok(json!({
                        "type": "ios-simulator/control_response",
                        "sessionId": session_id,
                        "success": true,
                        "exterior": cached,
                    }));
                }
                let bin = match self
                    .host_ops
                    .ensure_binary(&self.data_dir, &self.runtime_base_url)
                    .await
                {
                    Ok(b) => b,
                    Err(_) => {
                        return Ok(Self::err_resp(
                            session_id,
                            "failed",
                            Some(ENVIRONMENT_MESSAGE),
                            None,
                        ));
                    }
                };
                match self.host_ops.read_idle_exterior(&bin, udid).await {
                    Ok(ext) => {
                        let mut cache = self.exteriors.lock();
                        if cache.len() >= 16 {
                            cache.clear();
                        }
                        cache.insert(norm, ext.clone());
                        Ok(json!({
                            "type": "ios-simulator/control_response",
                            "sessionId": session_id,
                            "success": true,
                            "exterior": ext,
                        }))
                    }
                    Err(_) => Ok(Self::err_resp(
                        session_id,
                        "failed",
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
                let mut resp = Map::new();
                resp.insert("type".into(), json!("ios-simulator/control_response"));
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
                        "type": "ios-simulator/control_response",
                        "sessionId": session_id,
                        "success": true,
                    }));
                };
                {
                    let mut g = op.inner.lock();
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
                        "type": "ios-simulator/control_response",
                        "sessionId": session_id,
                        "success": true,
                        "preview": snap,
                    }))
                }
            }
            "start" => {
                let udid = cmd_obj
                    .get("udid")
                    .and_then(Value::as_str)
                    .filter(|u| is_valid_uuid(u))
                    .ok_or_else(|| {
                        PortError::new(PortErrorKind::InvalidInput, "valid udid is required")
                    })?;
                let norm = normalize_udid(udid);
                let key = (workspace_id.to_string(), session_id.to_string());

                // Reuse existing active operation for the same session+device.
                let existing = self
                    .ops
                    .lock()
                    .get(&key)
                    .and_then(|m| m.get(&norm))
                    .cloned();
                if let Some(cur) = existing {
                    if !cur.cancel.is_cancelled() {
                        if !from_agent {
                            self.attach_viewer(&cur, remote, true);
                        }
                        let plane = if from_agent {
                            cur.inner.lock().transport == "remote"
                        } else {
                            remote
                        };
                        return Ok(json!({
                            "type": "ios-simulator/control_response",
                            "sessionId": session_id,
                            "success": true,
                            "preview": cur.snapshot(plane),
                        }));
                    }
                    drop(
                        tokio::time::timeout(Duration::from_secs(10), cur.done_token.cancelled())
                            .await,
                    );
                }

                let operation_id = uuid::Uuid::new_v4().to_string();
                if !self.leases.lock().acquire(
                    norm.clone(),
                    owner_key.clone(),
                    operation_id.clone(),
                ) {
                    return Ok(Self::err_resp(
                        session_id,
                        "occupied",
                        Some("Another session is controlling this simulator."),
                        None,
                    ));
                }

                let viewer_attached_token = CancellationToken::new();
                if !from_agent {
                    viewer_attached_token.cancel();
                }
                let handle = Arc::new(OpHandle {
                    operation_id,
                    session_id: session_id.to_string(),
                    udid: udid.to_string(),
                    norm_udid: norm.clone(),
                    owner_key,
                    cancel: CancellationToken::new(),
                    viewer_attached_token,
                    done_token: CancellationToken::new(),
                    inner: Mutex::new(OpInner {
                        phase: "preparing".to_string(),
                        transport: if remote { "remote" } else { "local" }.to_string(),
                        message: None,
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
                    .insert(norm, Arc::clone(&handle));

                let snap = handle.snapshot(remote);
                self.spawn_operation(Arc::clone(&handle));
                Ok(json!({
                    "type": "ios-simulator/control_response",
                    "sessionId": session_id,
                    "success": true,
                    "preview": snap,
                }))
            }
            other => Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("Unknown iOS simulator action '{other}'"),
            )),
        }
    }

    fn attach_viewer(&self, handle: &Arc<OpHandle>, remote: bool, retry_failed: bool) {
        let mut launch_remote: Option<(u16, String, u64)> = None;
        {
            let mut g = handle.inner.lock();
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

        lody_task_scope::spawn_named("runtime.ios_simulator_preview", async move {
            let mut baguette_proc: Option<BaguetteProcess> = None;
            let mut gateway: Option<DevicePreviewGateway> = None;

            let run_res: PortResult<()> = async {
                let (devs, bin) = tokio::try_join!(
                    host_ops.list_devices(),
                    host_ops.ensure_binary(&data_dir, &runtime_base_url)
                )?;
                if handle.cancel.is_cancelled() {
                    return Ok(());
                }
                let Some(dev) = devs
                    .into_iter()
                    .find(|d| normalize_udid(&d.udid) == handle.norm_udid)
                else {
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
                        res = host_ops.boot_device(&dev.udid) => res?,
                    }
                }
                if handle.cancel.is_cancelled() {
                    return Ok(());
                }
                handle.inner.lock().phase = "connecting".to_string();

                // Agent-started previews defer capture until the first viewer attaches.
                if !handle.inner.lock().viewer_attached {
                    let deadline_ms = handle.inner.lock().deadline_ms;
                    let now_ms = clock.now_monotonic_ms().as_u64();
                    let remaining_ms = deadline_ms.saturating_sub(now_ms);
                    if remaining_ms == 0 {
                        handle.cancel.cancel();
                        return Ok(());
                    }
                    tokio::select! {
                        _ = handle.cancel.cancelled() => return Ok(()),
                        _ = handle.viewer_attached_token.cancelled() => {}
                        _ = tokio::time::sleep(Duration::from_millis(remaining_ms)) => {
                            handle.cancel.cancel();
                            return Ok(());
                        }
                    }
                }

                let proc = tokio::select! {
                    _ = handle.cancel.cancelled() => return Ok(()),
                    res = host_ops.start_baguette(&bin) => res?,
                };
                let b_port = proc.port;
                baguette_proc = Some(proc);

                let h_active = Arc::clone(&handle);
                let l_active = Arc::clone(&leases);
                let c_active = Arc::clone(&clock);
                let active_fn = Arc::new(move || {
                    !h_active.cancel.is_cancelled()
                        && c_active.now_monotonic_ms().as_u64() < h_active.inner.lock().deadline_ms
                        && l_active.lock().owns(
                            &h_active.norm_udid,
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

                let dev_type_lower = dev.device_type.to_ascii_lowercase();
                let software_kb =
                    dev_type_lower.contains("iphone") || dev_type_lower.contains("ipad");
                let backend = Arc::new(BaguetteGatewayBackend::new(
                    dev.udid.clone(),
                    b_port,
                    software_kb,
                ));
                let gw = DevicePreviewGateway::start(
                    handle.operation_id.clone(),
                    backend,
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

                // Wait for cancellation, idle expiry, or Baguette exit.
                let mut tick = tokio::time::interval(Duration::from_secs(1));
                loop {
                    tokio::select! {
                        _ = handle.cancel.cancelled() => break,
                        _ = tick.tick() => {
                            if clock.now_monotonic_ms().as_u64() >= handle.inner.lock().deadline_ms {
                                handle.cancel.cancel();
                                break;
                            }
                            if baguette_proc.as_mut().is_some_and(BaguetteProcess::has_exited) {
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

            // Joined teardown: remote tunnel -> gateway -> Baguette -> optional shutdown -> lease release.
            handle.cancel.cancel();
            let active_tunnel = handle.inner.lock().remote_tunnel.take();
            if let Some(qt) = active_tunnel {
                qt.close().await;
            }
            if let Some(gw) = gateway.take() {
                gw.close().await;
            }
            if let Some(mut proc) = baguette_proc.take() {
                drop(tokio::task::spawn_blocking(move || proc.stop_sync()).await);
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
            if should_shutdown && let Err(e) = host_ops.shutdown_device(&handle.udid).await {
                handle.inner.lock().shutdown_err = Some(if e.message.is_empty() {
                    "Preview stopped, but the simulator could not be shut down.".to_string()
                } else {
                    e.message
                });
            }
            leases
                .lock()
                .release(&handle.norm_udid, &handle.owner_key, &handle.operation_id);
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
                op.cancel.cancel();
                op.viewer_attached_token.cancel();
            }
        }
    }

    pub fn close_all(&self) {
        let all = std::mem::take(&mut *self.ops.lock());
        for (_, map) in all {
            for op in map.into_values() {
                op.cancel.cancel();
                op.viewer_attached_token.cancel();
            }
        }
        self.exteriors.lock().clear();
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
    lody_task_scope::spawn_named("runtime.ios_simulator_tunnel", async move {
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
                    "iOS simulator remote tunnel open failed"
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
