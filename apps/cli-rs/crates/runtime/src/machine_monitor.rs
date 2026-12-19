#![forbid(unsafe_code)]

use lody_ports::{
    ClockPort, IdGeneratorPort, MachineDiskInfo, MachineLifecycleCapability,
    MachineMonitorResourceUsage, MachineMonitorSampler, MachineMonitorSnapshot,
    MachineResourceInfo, MachineStatusSnapshot, PortResult,
};
use parking_lot::Mutex;
use std::path::Path;
use std::sync::Arc;
use sysinfo::{Disks, MemoryRefreshKind, Pid, ProcessRefreshKind, ProcessesToUpdate, System};

struct MonitorInner {
    sys: System,
    last_sampled_at_ms: Option<u64>,
}

pub struct HostMachineMonitorSampler {
    machine_id: String,
    instance_id: String,
    clock: Arc<dyn ClockPort>,
    inner: Mutex<MonitorInner>,
}

impl HostMachineMonitorSampler {
    pub fn new(
        machine_id: String,
        clock: Arc<dyn ClockPort>,
        ids: Arc<dyn IdGeneratorPort>,
    ) -> Self {
        let instance_id = ids.next_prefixed("lody-mm");
        let mut sys = System::new();
        sys.refresh_cpu_usage();
        let pid = Pid::from_u32(std::process::id());
        sys.refresh_memory_specifics(MemoryRefreshKind::nothing().with_ram());
        sys.refresh_processes_specifics(
            ProcessesToUpdate::Some(&[pid]),
            true,
            ProcessRefreshKind::nothing().with_memory().with_cpu(),
        );
        Self {
            machine_id,
            instance_id,
            clock,
            inner: Mutex::new(MonitorInner {
                sys,
                last_sampled_at_ms: None,
            }),
        }
    }
}

/// Returns the effective host/cgroup memory limit in bytes, or `0` when unavailable.
pub fn effective_host_memory_bytes() -> u64 {
    let mut sys = System::new();
    sys.refresh_memory_specifics(MemoryRefreshKind::nothing().with_ram());
    let total = sys.total_memory();
    if let Some(cgroup) = sys.cgroup_limits()
        && cgroup.total_memory > 0
    {
        return if total > 0 {
            total.min(cgroup.total_memory)
        } else {
            cgroup.total_memory
        };
    }
    total
}

fn host_platform_name() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

fn logical_cpu_cores() -> u32 {
    std::thread::available_parallelism()
        .ok()
        .and_then(|n| u32::try_from(n.get()).ok())
        .unwrap_or(1)
        .max(1)
}

fn round_tenths(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

fn read_data_dir_disk_info(data_dir: Option<&Path>) -> Option<MachineDiskInfo> {
    let dir = data_dir?;
    if !dir.exists() {
        return None;
    }
    let canonical = std::fs::canonicalize(dir).ok()?;
    let disks = Disks::new_with_refreshed_list();
    let best = disks
        .list()
        .iter()
        .filter(|disk| disk.total_space() > 0 && canonical.starts_with(disk.mount_point()))
        .max_by_key(|disk| disk.mount_point().as_os_str().len())?;
    let total = best.total_space();
    let free = best.available_space().min(total);
    if total == 0 {
        return None;
    }
    const GB: f64 = 1024.0 * 1024.0 * 1024.0;
    let total_gb = round_tenths(total as f64 / GB);
    let free_gb = round_tenths(free as f64 / GB);
    let used_percent =
        round_tenths((total.saturating_sub(free) as f64 / total as f64) * 100.0).clamp(0.0, 100.0);
    Some(MachineDiskInfo {
        total_gb,
        free_gb,
        used_percent,
    })
}

impl MachineMonitorSampler for HostMachineMonitorSampler {
    fn resources(&self, data_dir: &std::path::Path) -> Option<serde_json::Value> {
        use serde_json::json;
        let mut guard = self.inner.lock();
        let sys = &mut guard.sys;
        sys.refresh_memory_specifics(MemoryRefreshKind::nothing().with_ram());
        sys.refresh_cpu_usage();
        let total = sys.total_memory();
        if total == 0 {
            return None;
        }
        let free = sys.available_memory().min(total);
        let cpu = f64::from(sys.global_cpu_usage()).clamp(0., 100.);
        let cores = logical_cpu_cores();
        drop(guard);
        let gib = |bytes: u64| bytes as f64 / 1073741824.;
        let tenths = |bytes| (gib(bytes) * 10.).round() as u64;
        let mut result = json!({"r":{"cc":cores,"cp":(cpu*f64::from(cores)).round() as u64,"mt":tenths(total).max(1),"mu":tenths(total-free)},
            "resources":{"totalMemoryGB":gib(total),"usedMemoryGB":gib(total-free),"freeMemoryGB":gib(free),"totalCpus":cores,"cpuUsagePercent":cpu}});
        let disks = sysinfo::Disks::new_with_refreshed_list();
        if let Some(d) = disks
            .iter()
            .filter(|d| data_dir.starts_with(d.mount_point()) && d.total_space() > 0)
            .max_by_key(|d| d.mount_point().components().count())
        {
            let total = d.total_space();
            let free = d.available_space().min(total);
            result["r"]["dt"] = json!(tenths(total));
            result["r"]["df"] = json!(tenths(free));
            result["disk"] = json!({"totalGB":gib(total),"freeGB":gib(free),"usedPercent":100.*(total-free) as f64/total as f64});
        }
        Some(result)
    }

    fn sample(&self) -> PortResult<MachineMonitorSnapshot> {
        let sampled_at_ms = self.clock.now_epoch_ms().as_u64();
        let cpu_cores_count = logical_cpu_cores();
        let pid = Pid::from_u32(std::process::id());

        let (
            effective_memory_bytes,
            available_memory_bytes,
            mem_warning,
            cli_memory_bytes,
            cli_cpu_cores,
            cli_cpu_pct,
            sample_window_ms,
        ) = {
            let mut guard = self.inner.lock();
            guard
                .sys
                .refresh_memory_specifics(MemoryRefreshKind::nothing().with_ram());
            guard.sys.refresh_processes_specifics(
                ProcessesToUpdate::Some(&[pid]),
                true,
                ProcessRefreshKind::nothing().with_memory().with_cpu(),
            );
            let total = guard.sys.total_memory();
            let (effective, available, warning) = if total > 0 {
                let avail = guard.sys.available_memory().min(total);
                (total, avail, None)
            } else {
                (
                    1024 * 1024 * 1024,
                    512 * 1024 * 1024,
                    Some("memory_probe_unavailable".to_string()),
                )
            };

            let window = guard
                .last_sampled_at_ms
                .map(|prev| sampled_at_ms.saturating_sub(prev));
            guard.last_sampled_at_ms = Some(sampled_at_ms);

            let (mem_bytes, cpu_cores, cpu_pct) = match guard.sys.process(pid) {
                Some(proc_info) => {
                    let rss = Some(proc_info.memory());
                    let raw_pct = f64::from(proc_info.cpu_usage());
                    let (cores, pct) = if window.is_some() && raw_pct.is_finite() && raw_pct >= 0.0
                    {
                        let c = raw_pct / 100.0;
                        let p = (c / f64::from(cpu_cores_count.max(1))) * 100.0;
                        (Some(c), Some(p))
                    } else {
                        (None, None)
                    };
                    (rss, cores, pct)
                }
                None => (None, None, None),
            };
            (
                effective, available, warning, mem_bytes, cpu_cores, cpu_pct, window,
            )
        };

        let mut warnings = Vec::new();
        if let Some(w) = mem_warning {
            warnings.push(w);
        }

        let cli_control_plane = MachineMonitorResourceUsage {
            memory_bytes: cli_memory_bytes,
            cpu_cores: cli_cpu_cores,
            cpu_percent_of_machine: cli_cpu_pct,
            process_count: Some(1),
            memory_kind: if cli_memory_bytes.is_some() {
                "rss".to_string()
            } else {
                "unavailable".to_string()
            },
            quality: if cli_memory_bytes.is_some() {
                "exact-process".to_string()
            } else {
                "unavailable".to_string()
            },
        };

        Ok(MachineMonitorSnapshot {
            kind: "snapshot".to_string(),
            protocol_version: 1,
            machine_id: self.machine_id.clone(),
            instance_id: self.instance_id.clone(),
            updated_at_ms: sampled_at_ms,
            sample_window_ms,
            platform: host_platform_name().to_string(),
            cpu_logical_cores: cpu_cores_count,
            device_cpu_cores: None,
            effective_memory_bytes,
            available_memory_bytes,
            session_accounting: "unavailable".to_string(),
            cli_control_plane,
            sessions_aggregate: MachineMonitorResourceUsage::unavailable(),
            sessions: Vec::new(),
            sessions_truncated: false,
            warnings,
        })
    }

    fn sample_machine_status(
        &self,
        data_dir: Option<&Path>,
        include_disk: bool,
        launch_mode: &str,
    ) -> PortResult<MachineStatusSnapshot> {
        let cpu_cores_count = logical_cpu_cores();
        let (total_bytes, free_bytes) = {
            let mut guard = self.inner.lock();
            guard
                .sys
                .refresh_memory_specifics(MemoryRefreshKind::nothing().with_ram());
            let total = guard.sys.total_memory();
            let free = guard.sys.available_memory().min(total);
            (total, free)
        };
        let load_one = System::load_average().one;
        let cpu_usage_percent = if cpu_cores_count > 0 && load_one.is_finite() && load_one >= 0.0 {
            ((load_one / f64::from(cpu_cores_count)) * 100.0).min(100.0)
        } else {
            0.0
        };
        let resources = if total_bytes > 0 {
            const GB: f64 = 1024.0 * 1024.0 * 1024.0;
            Some(MachineResourceInfo {
                total_memory_gb: total_bytes as f64 / GB,
                used_memory_gb: total_bytes.saturating_sub(free_bytes) as f64 / GB,
                free_memory_gb: free_bytes as f64 / GB,
                total_cpus: cpu_cores_count,
                cpu_usage_percent,
            })
        } else {
            None
        };
        let disk = if include_disk {
            read_data_dir_disk_info(data_dir)
        } else {
            None
        };
        Ok(MachineStatusSnapshot {
            resources,
            disk,
            lifecycle: MachineLifecycleCapability::unsupported_for_mode(launch_mode),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::{SequentialIdGenerator, VirtualClock};

    #[test]
    fn sample_machine_status_reads_real_resources_optional_disk_and_honest_lifecycle() {
        let dir = tempfile::tempdir().expect("tempdir");
        let sampler = HostMachineMonitorSampler::new(
            "m-status-unit".to_string(),
            Arc::new(VirtualClock::new(1_760_000_000_000)),
            Arc::new(SequentialIdGenerator::new(1)),
        );

        let without_disk = sampler
            .sample_machine_status(Some(dir.path()), false, "daemon")
            .expect("status without disk");
        let res = without_disk.resources.expect("real host resources");
        assert!(res.total_memory_gb > 0.0);
        assert!(res.total_cpus >= 1);
        assert!(res.cpu_usage_percent >= 0.0 && res.cpu_usage_percent <= 100.0);
        assert!(without_disk.disk.is_none());
        assert_eq!(without_disk.lifecycle.launch_mode, "daemon");
        assert!(!without_disk.lifecycle.can_remote_restart);
        assert!(!without_disk.lifecycle.can_remote_upgrade);
        assert_eq!(
            without_disk.lifecycle.reason.as_deref(),
            Some("unsupported_install")
        );

        let with_disk = sampler
            .sample_machine_status(Some(dir.path()), true, "electron")
            .expect("status with disk");
        let disk = with_disk.disk.expect("disk info for existing tempdir");
        assert!(disk.total_gb > 0.0);
        assert!(disk.free_gb <= disk.total_gb);
        assert!(disk.used_percent >= 0.0 && disk.used_percent <= 100.0);
        assert_eq!(with_disk.lifecycle.launch_mode, "electron");
        assert_eq!(with_disk.lifecycle.reason.as_deref(), Some("electron"));

        let missing = dir.path().join("does-not-exist");
        let missing_disk = sampler
            .sample_machine_status(Some(&missing), true, "foreground")
            .expect("missing dir should not fail status");
        assert!(missing_disk.disk.is_none());
        assert_eq!(missing_disk.lifecycle.reason.as_deref(), Some("not_daemon"));
    }
}
