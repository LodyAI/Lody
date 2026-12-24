#![forbid(unsafe_code)]

use crate::effects::encode_uri_component;
use crate::error::PortResult;
use serde::{Deserialize, Serialize};
use std::path::Path;

pub const LODY_MACHINE_MONITOR_STATE_TTL_MS: i64 = 30_000;
pub const LODY_MACHINE_MONITOR_UNIX_SAMPLE_MS: u64 = 2_000;
pub const LODY_MACHINE_MONITOR_MACOS_SAMPLE_MS: u64 = 5_000;
pub const LODY_MACHINE_MONITOR_WINDOWS_SAMPLE_MS: u64 = 5_000;
pub const LODY_MACHINE_MONITOR_MAX_SESSION_ROWS: usize = 100;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineMonitorResourceUsage {
    pub memory_bytes: Option<u64>,
    pub cpu_cores: Option<f64>,
    pub cpu_percent_of_machine: Option<f64>,
    pub process_count: Option<u64>,
    pub memory_kind: String,
    pub quality: String,
}

impl MachineMonitorResourceUsage {
    pub fn unavailable() -> Self {
        Self {
            memory_bytes: None,
            cpu_cores: None,
            cpu_percent_of_machine: None,
            process_count: None,
            memory_kind: "unavailable".to_string(),
            quality: "unavailable".to_string(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpSessionMonitorSnapshot {
    pub session_id: String,
    pub parent_session_id: Option<String>,
    pub agent_cli_type: Option<String>,
    pub agent_type: Option<String>,
    pub status: String,
    pub last_activity_at_ms: Option<u64>,
    pub started_at_ms: Option<u64>,
    pub resource: MachineMonitorResourceUsage,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineMonitorSnapshot {
    pub kind: String,
    pub protocol_version: u32,
    pub machine_id: String,
    pub instance_id: String,
    pub updated_at_ms: u64,
    pub sample_window_ms: Option<u64>,
    pub platform: String,
    pub cpu_logical_cores: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_cpu_cores: Option<f64>,
    pub effective_memory_bytes: u64,
    pub available_memory_bytes: u64,
    pub session_accounting: String,
    pub cli_control_plane: MachineMonitorResourceUsage,
    pub sessions_aggregate: MachineMonitorResourceUsage,
    pub sessions: Vec<AcpSessionMonitorSnapshot>,
    pub sessions_truncated: bool,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineMonitorObserverState {
    pub kind: String,
    pub protocol_version: u32,
    pub machine_id: String,
    pub observer_id: String,
    pub updated_at_ms: u64,
    pub expires_at_ms: u64,
    pub force_sample_at_ms: Option<u64>,
}

/// Host compute and memory snapshot returned by `machine/status`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineResourceInfo {
    #[serde(rename = "totalMemoryGB")]
    pub total_memory_gb: f64,
    #[serde(rename = "usedMemoryGB")]
    pub used_memory_gb: f64,
    #[serde(rename = "freeMemoryGB")]
    pub free_memory_gb: f64,
    pub total_cpus: u32,
    pub cpu_usage_percent: f64,
}

/// Volume capacity snapshot for the Lody data directory returned when `includeDisk` is requested.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineDiskInfo {
    #[serde(rename = "totalGB")]
    pub total_gb: f64,
    #[serde(rename = "freeGB")]
    pub free_gb: f64,
    pub used_percent: f64,
}

/// Honest remote restart/upgrade capability reported by this host process.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineLifecycleCapability {
    pub launch_mode: String,
    pub can_remote_restart: bool,
    pub can_remote_upgrade: bool,
    pub reason: Option<String>,
}

impl MachineLifecycleCapability {
    /// Constructs the honest remote restart/upgrade capability descriptor for the given launch mode.
    pub fn unsupported_for_mode(launch_mode: &str) -> Self {
        let mode = match launch_mode {
            "daemon" | "foreground" | "electron" => launch_mode,
            _ => "unknown",
        };
        let reason = match mode {
            "electron" => "electron",
            "foreground" => "not_daemon",
            _ => "unsupported_install",
        };
        Self {
            launch_mode: mode.to_string(),
            can_remote_restart: mode == "daemon",
            can_remote_upgrade: false,
            reason: Some(reason.to_string()),
        }
    }
}

/// Live machine status snapshot sampled for `machine/status`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineStatusSnapshot {
    pub resources: Option<MachineResourceInfo>,
    pub disk: Option<MachineDiskInfo>,
    pub lifecycle: MachineLifecycleCapability,
}

pub trait MachineMonitorSampler: Send + Sync {
    /// The snapshot published to one Workspace. It lists only that Workspace's agents.
    fn sample(&self, workspace_id: &str) -> PortResult<MachineMonitorSnapshot>;

    /// Samples host resources, optional data-dir volume usage, and lifecycle capabilities.
    fn sample_machine_status(
        &self,
        _data_dir: Option<&Path>,
        _include_disk: bool,
        launch_mode: &str,
    ) -> PortResult<MachineStatusSnapshot> {
        Ok(MachineStatusSnapshot {
            resources: None,
            disk: None,
            lifecycle: MachineLifecycleCapability::unsupported_for_mode(launch_mode),
        })
    }

    /// Compact presence counters and the corresponding machine/status fields.
    fn resources(&self, _data_dir: &std::path::Path) -> Option<serde_json::Value> {
        None
    }
}

pub fn get_machine_monitor_snapshot_key(machine_id: &str, instance_id: &str) -> String {
    format!(
        "snapshot:{}:{}",
        encode_uri_component(machine_id),
        encode_uri_component(instance_id)
    )
}

pub fn get_machine_monitor_observer_key(machine_id: &str, observer_id: &str) -> String {
    format!(
        "observer:{}:{}",
        encode_uri_component(machine_id),
        encode_uri_component(observer_id)
    )
}

pub fn platform_machine_monitor_sample_ms() -> u64 {
    if cfg!(target_os = "windows") {
        LODY_MACHINE_MONITOR_WINDOWS_SAMPLE_MS
    } else if cfg!(target_os = "macos") {
        LODY_MACHINE_MONITOR_MACOS_SAMPLE_MS
    } else {
        LODY_MACHINE_MONITOR_UNIX_SAMPLE_MS
    }
}
