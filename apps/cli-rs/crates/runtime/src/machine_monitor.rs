#![forbid(unsafe_code)]

use lody_ports::{
    ClockPort, IdGeneratorPort, MachineMonitorResourceUsage, MachineMonitorSampler,
    MachineMonitorSnapshot, PortResult,
};
use parking_lot::Mutex;
use std::sync::Arc;
use sysinfo::{MemoryRefreshKind, Pid, ProcessRefreshKind, ProcessesToUpdate, System};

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
}
