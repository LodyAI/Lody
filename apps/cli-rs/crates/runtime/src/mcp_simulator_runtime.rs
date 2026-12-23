#[path = "android_emulator/mod.rs"]
pub mod android_emulator;
#[path = "device_preview/mod.rs"]
pub mod device_preview;
#[path = "ios_simulator/mod.rs"]
pub mod ios_simulator;

use crate::DaemonRuntime;
use android_emulator::AndroidEmulatorManager;
use device_preview::tunnel::WebPreviewTunnelOpener;
use ios_simulator::IosSimulatorManager;
use lody_app::{
    DevicePreviewCallerPath, PortError, PortErrorKind, PortResult, SessionId, VerifiedPrincipal,
    WorkspaceId,
};
use parking_lot::RwLock;
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::process::{Command, Stdio};
use std::sync::{Arc, OnceLock};

fn ios_managers() -> &'static RwLock<BTreeMap<String, Arc<IosSimulatorManager>>> {
    static MAP: OnceLock<RwLock<BTreeMap<String, Arc<IosSimulatorManager>>>> = OnceLock::new();
    MAP.get_or_init(|| RwLock::new(BTreeMap::new()))
}

fn ios_manager_for(runtime: &DaemonRuntime) -> Arc<IosSimulatorManager> {
    let key = runtime.code_collab_v3_host_instance.clone();
    if let Some(existing) = ios_managers().read().get(&key).cloned() {
        return existing;
    }
    let data_dir = runtime.project_catalog_data_dir.clone().unwrap_or_else(|| {
        lody_env::home_dir()
            .unwrap_or_else(std::env::temp_dir)
            .join(".lody")
    });
    let runtime_base_url = match runtime.deps.artifacts.source() {
        lody_ports::ManagedArtifactSource::PublicDefault { base_url }
        | lody_ports::ManagedArtifactSource::Mirror { base_url } => base_url.clone(),
        _ => "https://api.lody.ai".to_string(),
    };
    let tunnel_opener = Arc::new(WebPreviewTunnelOpener::new(
        Arc::clone(&runtime.preview_worker),
        crate::web_preview::LaunchContext::from_runtime(runtime),
    ));
    let mgr = Arc::new(IosSimulatorManager::new_real(
        data_dir,
        runtime_base_url,
        Arc::clone(&runtime.deps.clock),
        tunnel_opener,
    ));
    let mut map = ios_managers().write();
    let entry = Arc::clone(map.entry(key.clone()).or_insert_with(|| Arc::clone(&mgr)));
    drop(map);

    // Ensure all Baguette / guest-button / tunnel helper processes stop when the daemon quits.
    let cancel = runtime.root_cancel.clone();
    let mgr_drop = Arc::clone(&entry);
    let spawn_cleanup = |handle: &tokio::runtime::Handle| {
        handle.spawn(async move {
            cancel.cancelled().await;
            mgr_drop.close_all();
            ios_managers().write().remove(&key);
        });
    };
    if let Ok(h) = tokio::runtime::Handle::try_current() {
        spawn_cleanup(&h);
    } else if let Some(rt) = &runtime.owned_tokio {
        spawn_cleanup(rt.handle());
    }
    entry
}

pub(crate) fn close_ios_simulator_session(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
) {
    if let Some(mgr) = ios_managers()
        .read()
        .get(&runtime.code_collab_v3_host_instance)
        .cloned()
    {
        mgr.close_session(&workspace_id.0, &session_id.0);
    }
}

#[cfg(test)]
pub(crate) fn set_ios_manager_for_test(runtime: &DaemonRuntime, mgr: Arc<IosSimulatorManager>) {
    ios_managers()
        .write()
        .insert(runtime.code_collab_v3_host_instance.clone(), mgr);
}

pub(crate) fn verify_plaintext_remote_device_preview(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    session_id: &str,
    action: &str,
    command: &Value,
    params: &Value,
) -> bool {
    let Some(proof) = params.get("proof").filter(|v| !v.is_null()) else {
        return false;
    };
    let Some(backend) = runtime.deps.backend.as_ref() else {
        return false;
    };
    let requested_by = params
        .get("requestedByUserId")
        .and_then(Value::as_str)
        .unwrap_or("");
    let verify_input = json!({
        "workspaceId": workspace_id.0,
        "machineId": runtime.deps.machine_id.0,
        "sessionId": session_id,
        "requestedByUserId": requested_by,
        "action": action,
        "command": command,
        "responseKey": params.get("responseKey"),
        "proof": proof,
    });
    backend
        .control_plane()
        .verify_session_preview_control(&verify_input)
        .ok()
        .is_some_and(|v| v.get("allowed").and_then(Value::as_bool) == Some(true))
}

pub(crate) fn handle_ios_simulator_control(
    runtime: &DaemonRuntime,
    _caller: &VerifiedPrincipal,
    workspace_id: &WorkspaceId,
    params: Value,
    path: DevicePreviewCallerPath,
) -> PortResult<Value> {
    let session_id = params
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "missing params.sessionId"))?
        .to_string();
    let command = params
        .get("command")
        .cloned()
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "missing params.command"))?;
    if path == DevicePreviewCallerPath::PlaintextRemote
        && !verify_plaintext_remote_device_preview(
            runtime,
            workspace_id,
            &session_id,
            "ios-simulator",
            &command,
            &params,
        )
    {
        return Ok(json!({
            "type": "ios-simulator/control_response",
            "sessionId": session_id,
            "success": false,
            "error": "denied",
            "message": "This session cannot control the simulator.",
        }));
    }
    let (remote, from_agent) = match path {
        DevicePreviewCallerPath::Local { from_agent } => (false, from_agent),
        DevicePreviewCallerPath::PlaintextRemote | DevicePreviewCallerPath::EncryptedRemote => {
            (true, false)
        }
    };
    let mgr = ios_manager_for(runtime);
    let ws = workspace_id.0.clone();
    runtime.block_on_sync("iOS simulator runtime unavailable", async move {
        mgr.control(&ws, &session_id, &command, remote, from_agent)
            .await
    })
}

fn android_managers() -> &'static RwLock<BTreeMap<String, Arc<AndroidEmulatorManager>>> {
    static MAP: OnceLock<RwLock<BTreeMap<String, Arc<AndroidEmulatorManager>>>> = OnceLock::new();
    MAP.get_or_init(|| RwLock::new(BTreeMap::new()))
}

#[cfg(test)]
pub(crate) fn set_android_manager_for_test(
    runtime: &DaemonRuntime,
    mgr: Arc<AndroidEmulatorManager>,
) {
    android_managers()
        .write()
        .insert(runtime.code_collab_v3_host_instance.clone(), mgr);
}

fn android_manager_for(runtime: &DaemonRuntime) -> Arc<AndroidEmulatorManager> {
    let key = runtime.code_collab_v3_host_instance.clone();
    if let Some(existing) = android_managers().read().get(&key).cloned() {
        return existing;
    }
    let data_dir = runtime.project_catalog_data_dir.clone().unwrap_or_else(|| {
        lody_env::home_dir()
            .unwrap_or_else(std::env::temp_dir)
            .join(".lody")
    });
    let runtime_base_url = match runtime.deps.artifacts.source() {
        lody_ports::ManagedArtifactSource::PublicDefault { base_url }
        | lody_ports::ManagedArtifactSource::Mirror { base_url } => base_url.clone(),
        _ => "https://api.lody.ai".to_string(),
    };
    let tunnel_opener = Arc::new(WebPreviewTunnelOpener::new(
        Arc::clone(&runtime.preview_worker),
        crate::web_preview::LaunchContext::from_runtime(runtime),
    ));
    let mgr = Arc::new(AndroidEmulatorManager::new_real(
        data_dir,
        runtime_base_url,
        Arc::clone(&runtime.deps.clock),
        tunnel_opener,
    ));
    let mut map = android_managers().write();
    let entry = Arc::clone(map.entry(key.clone()).or_insert_with(|| Arc::clone(&mgr)));
    drop(map);

    let cancel = runtime.root_cancel.clone();
    let mgr_drop = Arc::clone(&entry);
    let spawn_cleanup = |handle: &tokio::runtime::Handle| {
        handle.spawn(async move {
            cancel.cancelled().await;
            mgr_drop.close_all();
            android_managers().write().remove(&key);
        });
    };
    if let Ok(h) = tokio::runtime::Handle::try_current() {
        spawn_cleanup(&h);
    } else if let Some(rt) = &runtime.owned_tokio {
        spawn_cleanup(rt.handle());
    }
    entry
}

pub(crate) fn close_android_emulator_session(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
) {
    if let Some(mgr) = android_managers()
        .read()
        .get(&runtime.code_collab_v3_host_instance)
        .cloned()
    {
        mgr.close_session(&workspace_id.0, &session_id.0);
    }
}

pub(crate) fn handle_android_emulator_control(
    runtime: &DaemonRuntime,
    _caller: &VerifiedPrincipal,
    workspace_id: &WorkspaceId,
    params: Value,
    path: DevicePreviewCallerPath,
) -> PortResult<Value> {
    let session_id = params
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "missing params.sessionId"))?
        .to_string();
    let command = params
        .get("command")
        .cloned()
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "missing params.command"))?;
    if path == DevicePreviewCallerPath::PlaintextRemote
        && !verify_plaintext_remote_device_preview(
            runtime,
            workspace_id,
            &session_id,
            "android-emulator",
            &command,
            &params,
        )
    {
        return Ok(json!({
            "type": "android-emulator/control_response",
            "sessionId": session_id,
            "success": false,
            "error": "denied",
            "message": "This session cannot control the simulator.",
        }));
    }
    let (remote, from_agent) = match path {
        DevicePreviewCallerPath::Local { from_agent } => (false, from_agent),
        DevicePreviewCallerPath::PlaintextRemote | DevicePreviewCallerPath::EncryptedRemote => {
            (true, false)
        }
    };
    let mgr = android_manager_for(runtime);
    let ws = workspace_id.0.clone();
    runtime.block_on_sync("Android emulator runtime unavailable", async move {
        mgr.control(&ws, &session_id, &command, remote, from_agent)
            .await
    })
}

#[derive(Debug, Clone)]
struct ActiveSimulatorPreview {
    operation_id: String,
    workspace_id: String,
    session_id: String,
    platform: String,
    device_id: String,
    phase: String,
}

#[derive(Default)]
struct SimulatorPreviewRegistry {
    /// Keyed by `(platform, device_id)`.
    by_device: BTreeMap<(String, String), ActiveSimulatorPreview>,
}

fn registry() -> &'static RwLock<SimulatorPreviewRegistry> {
    static REG: OnceLock<RwLock<SimulatorPreviewRegistry>> = OnceLock::new();
    REG.get_or_init(|| RwLock::new(SimulatorPreviewRegistry::default()))
}

fn response_type(platform: &str) -> &'static str {
    if platform == "ios" {
        "ios-simulator/control_response"
    } else {
        "android-emulator/control_response"
    }
}

fn err_response(platform: &str, session_id: &SessionId, error: &str, message: &str) -> Value {
    json!({
        "type": response_type(platform),
        "sessionId": session_id.0,
        "success": false,
        "error": error,
        "message": message,
    })
}

fn preview_json(platform: &str, preview: &ActiveSimulatorPreview) -> Value {
    if platform == "ios" {
        json!({
            "operationId": preview.operation_id,
            "udid": preview.device_id,
            "phase": preview.phase,
            "transport": "local",
        })
    } else {
        json!({
            "operationId": preview.operation_id,
            "id": preview.device_id,
            "phase": preview.phase,
            "transport": "local",
        })
    }
}

fn occupancy_for(
    reg: &SimulatorPreviewRegistry,
    platform: &str,
    device_id: &str,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
) -> &'static str {
    match reg
        .by_device
        .get(&(platform.to_string(), device_id.to_string()))
    {
        None => "available",
        Some(active)
            if active.workspace_id == workspace_id.0 && active.session_id == session_id.0 =>
        {
            "this-session"
        }
        Some(_) => "other-session",
    }
}

fn run_capture(program: &str, args: &[&str]) -> Result<(bool, String, String), std::io::Error> {
    let out = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .output()?;
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    Ok((out.status.success(), stdout, stderr))
}

fn resolve_android_tool(binary: &str, sdk_subdir: &str) -> Option<String> {
    if let Ok((true, _, _)) = run_capture(binary, &["--version"]) {
        return Some(binary.to_string());
    }
    if binary == "adb"
        && let Ok((true, _, _)) = run_capture(binary, &["version"])
    {
        return Some(binary.to_string());
    }
    if binary == "emulator"
        && let Ok((true, _, _)) = run_capture(binary, &["-list-avds"])
    {
        return Some(binary.to_string());
    }
    if let Some(home) = lody_env::home_dir() {
        for sdk_rel in ["Library/Android/sdk", "Android/Sdk"] {
            let candidate = home.join(sdk_rel).join(sdk_subdir).join(binary);
            if candidate.is_file() {
                return Some(candidate.to_string_lossy().to_string());
            }
        }
    }
    None
}

#[derive(Debug, Clone)]
struct SimDevice {
    id: String,
    name: String,
    runtime: String,
    device_type: String,
    state: String,
    available: bool,
    unavailable_reason: Option<String>,
}

fn list_ios_devices() -> Result<Vec<SimDevice>, (&'static str, String)> {
    let (ok, stdout, stderr) = run_capture("xcrun", &["simctl", "list", "devices", "--json"])
        .map_err(|_| {
            (
                "environment",
                "Xcode / xcrun simctl is not available on this machine.".to_string(),
            )
        })?;
    if !ok {
        let detail = stderr.trim();
        let msg = if detail.is_empty() {
            "xcrun simctl list devices failed.".to_string()
        } else {
            format!("xcrun simctl unavailable: {detail}")
        };
        return Err(("environment", msg));
    }
    let parsed: Value = serde_json::from_str(&stdout).map_err(|_| {
        (
            "failed",
            "Failed to parse xcrun simctl device list output.".to_string(),
        )
    })?;
    let Some(by_runtime) = parsed.get("devices").and_then(Value::as_object) else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for (runtime_key, list) in by_runtime {
        let Some(arr) = list.as_array() else {
            continue;
        };
        let runtime_label = runtime_key
            .strip_prefix("com.apple.CoreSimulator.SimRuntime.")
            .unwrap_or(runtime_key)
            .replace('-', " ");
        for item in arr {
            let Some(udid) = item.get("udid").and_then(Value::as_str) else {
                continue;
            };
            let name = item
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("iOS Simulator")
                .to_string();
            let state = item
                .get("state")
                .and_then(Value::as_str)
                .unwrap_or("Shutdown")
                .to_string();
            let device_type = item
                .get("deviceTypeIdentifier")
                .and_then(Value::as_str)
                .map(|s| {
                    s.strip_prefix("com.apple.CoreSimulator.SimDeviceType.")
                        .unwrap_or(s)
                        .to_string()
                })
                .unwrap_or_default();
            let available = item
                .get("isAvailable")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let unavailable_reason = item
                .get("availabilityError")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            out.push(SimDevice {
                id: udid.to_string(),
                name,
                runtime: runtime_label.clone(),
                device_type,
                state,
                available,
                unavailable_reason,
            });
        }
    }
    Ok(out)
}

fn list_android_devices() -> Result<Vec<SimDevice>, (&'static str, String)> {
    let adb_bin = resolve_android_tool("adb", "platform-tools");
    let emu_bin = resolve_android_tool("emulator", "emulator");
    if adb_bin.is_none() && emu_bin.is_none() {
        return Err((
            "environment",
            "Android SDK (adb / emulator) is not available on this machine.".to_string(),
        ));
    }

    let mut running_serials: Vec<String> = Vec::new();
    if let Some(ref adb) = adb_bin
        && let Ok((true, stdout, _)) = run_capture(adb, &["devices"])
    {
        for line in stdout.lines().skip(1) {
            let mut parts = line.split_whitespace();
            if let (Some(serial), Some("device")) = (parts.next(), parts.next())
                && serial.starts_with("emulator-")
            {
                running_serials.push(serial.to_string());
            }
        }
    }

    let mut running_avds: Vec<String> = Vec::new();
    if let Some(ref adb) = adb_bin {
        for serial in &running_serials {
            if let Ok((true, stdout, _)) = run_capture(adb, &["-s", serial, "emu", "avd", "name"])
                && let Some(first_line) = stdout.lines().next().map(str::trim)
                && !first_line.is_empty()
                && first_line != "OK"
            {
                running_avds.push(first_line.to_string());
            }
        }
    }

    let mut avd_names: Vec<String> = Vec::new();
    if let Some(ref emu) = emu_bin
        && let Ok((true, stdout, _)) = run_capture(emu, &["-list-avds"])
    {
        for line in stdout.lines() {
            let trimmed = line.trim();
            if !trimmed.is_empty() {
                avd_names.push(trimmed.to_string());
            }
        }
    }

    for avd in &running_avds {
        if !avd_names.contains(avd) {
            avd_names.push(avd.clone());
        }
    }

    let mut out = Vec::with_capacity(avd_names.len());
    for avd in avd_names {
        let booted = running_avds.iter().any(|r| r == &avd);
        out.push(SimDevice {
            id: avd.clone(),
            name: avd,
            runtime: "Android".to_string(),
            device_type: "AVD".to_string(),
            state: if booted {
                "Booted".to_string()
            } else {
                "Shutdown".to_string()
            },
            available: true,
            unavailable_reason: None,
        });
    }
    Ok(out)
}

fn device_to_json(platform: &str, dev: &SimDevice, occupancy: &'static str) -> Value {
    let mut obj = Map::new();
    if platform == "ios" {
        obj.insert("udid".into(), json!(dev.id));
    } else {
        obj.insert("id".into(), json!(dev.id));
    }
    obj.insert("name".into(), json!(dev.name));
    obj.insert("runtime".into(), json!(dev.runtime));
    obj.insert("deviceType".into(), json!(dev.device_type));
    obj.insert("state".into(), json!(dev.state));
    obj.insert("available".into(), json!(dev.available));
    if let Some(ref reason) = dev.unavailable_reason {
        obj.insert("unavailableReason".into(), json!(reason));
    }
    obj.insert("occupancy".into(), json!(occupancy));
    Value::Object(obj)
}

pub(crate) fn handle_simulator_preview_control(
    runtime: &DaemonRuntime,
    _caller: &VerifiedPrincipal,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    platform: &str,
    command: Value,
) -> PortResult<Value> {
    if platform != "ios" && platform != "android" {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("Unsupported simulator platform '{platform}'"),
        ));
    }

    if platform == "ios" {
        return handle_ios_simulator_control(
            runtime,
            _caller,
            workspace_id,
            json!({
                "sessionId": session_id.0,
                "command": command,
            }),
            DevicePreviewCallerPath::Local { from_agent: true },
        );
    }

    if platform == "android" {
        return handle_android_emulator_control(
            runtime,
            _caller,
            workspace_id,
            json!({
                "sessionId": session_id.0,
                "command": command,
            }),
            DevicePreviewCallerPath::Local { from_agent: true },
        );
    }

    let Some(obj) = command.as_object() else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "simulator command must be an object",
        ));
    };
    let action = obj
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "action is required"))?;

    match action {
        "list" => {
            let devices = if platform == "ios" {
                list_ios_devices()
            } else {
                list_android_devices()
            };
            match devices {
                Ok(list) => {
                    let reg = registry().read();
                    let devices_json: Vec<Value> = list
                        .iter()
                        .map(|d| {
                            let occ =
                                occupancy_for(&reg, platform, &d.id, workspace_id, session_id);
                            device_to_json(platform, d, occ)
                        })
                        .collect();
                    Ok(json!({
                        "type": response_type(platform),
                        "sessionId": session_id.0,
                        "success": true,
                        "devices": devices_json,
                    }))
                }
                Err((code, msg)) => Ok(err_response(platform, session_id, code, &msg)),
            }
        }
        "start" => {
            let device_id = if platform == "ios" {
                obj.get("udid").and_then(Value::as_str)
            } else {
                obj.get("id").and_then(Value::as_str)
            }
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    if platform == "ios" {
                        "udid is required for iOS start"
                    } else {
                        "id is required for Android start"
                    },
                )
            })?;

            // Check device existence and host tools before claiming occupancy.
            let devices = if platform == "ios" {
                list_ios_devices()
            } else {
                list_android_devices()
            };
            let list = match devices {
                Ok(l) => l,
                Err((code, msg)) => return Ok(err_response(platform, session_id, code, &msg)),
            };
            let Some(dev) = list.iter().find(|d| d.id == device_id) else {
                return Ok(err_response(
                    platform,
                    session_id,
                    "unavailable",
                    &format!("Simulator device '{device_id}' was not found on this host."),
                ));
            };
            if !dev.available {
                return Ok(err_response(
                    platform,
                    session_id,
                    "unavailable",
                    dev.unavailable_reason
                        .as_deref()
                        .unwrap_or("Simulator device is unavailable."),
                ));
            }

            {
                let reg = registry().read();
                if let Some(existing) = reg
                    .by_device
                    .get(&(platform.to_string(), device_id.to_string()))
                {
                    if existing.workspace_id != workspace_id.0
                        || existing.session_id != session_id.0
                    {
                        return Ok(err_response(
                            platform,
                            session_id,
                            "occupied",
                            "Device is currently controlled by another session.",
                        ));
                    }
                    return Ok(json!({
                        "type": response_type(platform),
                        "sessionId": session_id.0,
                        "success": true,
                        "preview": preview_json(platform, existing),
                    }));
                }
            }

            let phase = if dev.state == "Booted" {
                "ready".to_string()
            } else if platform == "ios" {
                match run_capture("xcrun", &["simctl", "boot", device_id]) {
                    Ok((true, _, _)) => "booting".to_string(),
                    Ok((false, _, stderr)) => {
                        if stderr.contains("current state: Booted") {
                            "ready".to_string()
                        } else {
                            return Ok(err_response(platform, session_id, "failed", stderr.trim()));
                        }
                    }
                    Err(_) => {
                        return Ok(err_response(
                            platform,
                            session_id,
                            "environment",
                            "Xcode / xcrun simctl is not available on this machine.",
                        ));
                    }
                }
            } else {
                let Some(emu_bin) = resolve_android_tool("emulator", "emulator") else {
                    return Ok(err_response(
                        platform,
                        session_id,
                        "environment",
                        "Android emulator binary is not available on this machine.",
                    ));
                };
                match Command::new(emu_bin)
                    .args(["-avd", device_id])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
                {
                    Ok(_child) => "booting".to_string(),
                    Err(err) => {
                        return Ok(err_response(
                            platform,
                            session_id,
                            "failed",
                            &format!("Failed to launch Android emulator: {err}"),
                        ));
                    }
                }
            };

            let op_id = format!("sim-{}-{}", platform, runtime.deps.ids.next_uuid());
            let entry = ActiveSimulatorPreview {
                operation_id: op_id,
                workspace_id: workspace_id.0.clone(),
                session_id: session_id.0.clone(),
                platform: platform.to_string(),
                device_id: device_id.to_string(),
                phase,
            };
            registry()
                .write()
                .by_device
                .insert((platform.to_string(), device_id.to_string()), entry.clone());

            Ok(json!({
                "type": response_type(platform),
                "sessionId": session_id.0,
                "success": true,
                "preview": preview_json(platform, &entry),
            }))
        }
        "status" => {
            let requested_op = obj.get("operationId").and_then(Value::as_str);
            let reg = registry().read();
            let found = reg.by_device.values().find(|p| {
                p.platform == platform
                    && p.workspace_id == workspace_id.0
                    && p.session_id == session_id.0
                    && requested_op.is_none_or(|op| p.operation_id == op)
            });
            match found {
                Some(active) => Ok(json!({
                    "type": response_type(platform),
                    "sessionId": session_id.0,
                    "success": true,
                    "preview": preview_json(platform, active),
                })),
                None => {
                    if requested_op.is_some() {
                        Ok(err_response(
                            platform,
                            session_id,
                            "unavailable",
                            "No active simulator preview matches the given operationId.",
                        ))
                    } else {
                        Ok(json!({
                            "type": response_type(platform),
                            "sessionId": session_id.0,
                            "success": true,
                        }))
                    }
                }
            }
        }
        "stop" => {
            let op_id = obj
                .get("operationId")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "operationId is required for stop",
                    )
                })?;
            let mut reg = registry().write();
            let matching_key = reg
                .by_device
                .iter()
                .find(|(_, p)| {
                    p.platform == platform
                        && p.workspace_id == workspace_id.0
                        && p.session_id == session_id.0
                        && p.operation_id == op_id
                })
                .map(|(k, _)| k.clone());
            match matching_key.and_then(|k| reg.by_device.remove(&k)) {
                Some(mut stopped) => {
                    stopped.phase = "closed".to_string();
                    Ok(json!({
                        "type": response_type(platform),
                        "sessionId": session_id.0,
                        "success": true,
                        "preview": preview_json(platform, &stopped),
                    }))
                }
                None => Ok(err_response(
                    platform,
                    session_id,
                    "unavailable",
                    "No active simulator preview matches the given operationId.",
                )),
            }
        }
        other => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("Unknown simulator action '{other}'"),
        )),
    }
}
