#![forbid(unsafe_code)]

use lody_ports::{
    MachineMonitorResourceUsage, MachineMonitorSampler, MachineMonitorSnapshot, PortResult,
};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Copy)]
struct CliCpuBaseline {
    sampled_at_ms: u64,
    cpu_time_micros: u64,
}

pub struct HostMachineMonitorSampler {
    machine_id: String,
    instance_id: String,
    cli_baseline: Mutex<Option<CliCpuBaseline>>,
}

impl HostMachineMonitorSampler {
    pub fn new(machine_id: String) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let instance_id = format!("lody-mm-{}-{nanos:x}", std::process::id());
        Self {
            machine_id,
            instance_id,
            cli_baseline: Mutex::new(None),
        }
    }
}

fn current_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| u64::try_from(d.as_millis()).ok())
        .unwrap_or(0)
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

#[cfg(target_os = "macos")]
fn read_host_memory() -> (u64, u64, Option<String>) {
    let total_bytes = Command::new("sysctl")
        .args(["-n", "hw.memsize"])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .and_then(|s| s.trim().parse::<u64>().ok());

    let Some(total) = total_bytes.filter(|&v| v > 0) else {
        return (
            1024 * 1024 * 1024,
            512 * 1024 * 1024,
            Some("memory_probe_unavailable".to_string()),
        );
    };

    let available = Command::new("vm_stat")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .and_then(|text| parse_macos_vm_stat(&text))
        .map(|avail| avail.min(total))
        .unwrap_or(total / 2);

    (total, available, None)
}

#[cfg(target_os = "macos")]
fn parse_macos_vm_stat(text: &str) -> Option<u64> {
    let mut lines = text.lines();
    let header = lines.next()?;
    let page_size = header
        .split("page size of ")
        .nth(1)
        .and_then(|rest| rest.split_whitespace().next())
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(4096);

    let mut reclaimable_pages: u64 = 0;
    for line in lines {
        let Some((label, raw_val)) = line.split_once(':') else {
            continue;
        };
        if matches!(
            label.trim(),
            "Pages free" | "Pages inactive" | "Pages speculative" | "Pages purgeable"
        ) && let Ok(pages) = raw_val.trim().trim_end_matches('.').parse::<u64>()
        {
            reclaimable_pages = reclaimable_pages.saturating_add(pages);
        }
    }
    Some(reclaimable_pages.saturating_mul(page_size))
}

#[cfg(target_os = "linux")]
fn read_host_memory() -> (u64, u64, Option<String>) {
    let Ok(meminfo) = std::fs::read_to_string("/proc/meminfo") else {
        return (
            1024 * 1024 * 1024,
            512 * 1024 * 1024,
            Some("memory_probe_unavailable".to_string()),
        );
    };
    let mut total_kb = None;
    let mut avail_kb = None;
    let mut free_kb = 0u64;
    let mut buffers_kb = 0u64;
    let mut cached_kb = 0u64;

    for line in meminfo.lines() {
        let Some((key, rest)) = line.split_once(':') else {
            continue;
        };
        let value_kb = rest
            .split_whitespace()
            .next()
            .and_then(|s| s.parse::<u64>().ok());
        let Some(kb) = value_kb else {
            continue;
        };
        match key.trim() {
            "MemTotal" => total_kb = Some(kb),
            "MemAvailable" => avail_kb = Some(kb),
            "MemFree" => free_kb = kb,
            "Buffers" => buffers_kb = kb,
            "Cached" => cached_kb = kb,
            _ => {}
        }
    }

    let Some(mut effective) = total_kb.map(|kb| kb.saturating_mul(1024)).filter(|&v| v > 0) else {
        return (
            1024 * 1024 * 1024,
            512 * 1024 * 1024,
            Some("memory_probe_unavailable".to_string()),
        );
    };
    let mut available = avail_kb
        .map(|kb| kb.saturating_mul(1024))
        .unwrap_or_else(|| {
            free_kb
                .saturating_add(buffers_kb)
                .saturating_add(cached_kb)
                .saturating_mul(1024)
        })
        .min(effective);

    if let Ok(raw_max) = std::fs::read_to_string("/sys/fs/cgroup/memory.max")
        && let Ok(limit) = raw_max.trim().parse::<u64>()
        && limit > 0
        && limit < effective
    {
        effective = limit;
        if let Ok(raw_cur) = std::fs::read_to_string("/sys/fs/cgroup/memory.current")
            && let Ok(current) = raw_cur.trim().parse::<u64>()
        {
            available = available.min(limit.saturating_sub(current));
        } else {
            available = available.min(limit);
        }
    }

    (effective, available, None)
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn read_host_memory() -> (u64, u64, Option<String>) {
    (
        1024 * 1024 * 1024,
        512 * 1024 * 1024,
        Some("memory_probe_unavailable".to_string()),
    )
}

#[cfg(target_os = "macos")]
fn parse_ps_cputime_micros(raw: &str) -> Option<u64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (days, rest) = match trimmed.split_once('-') {
        Some((d, r)) => (d.parse::<u64>().ok()?, r),
        None => (0, trimmed),
    };
    let parts: Vec<&str> = rest.split(':').collect();
    let (hours, mins, secs_str) = match parts.as_slice() {
        [m, s] => (0u64, m.parse::<u64>().ok()?, *s),
        [h, m, s] => (h.parse::<u64>().ok()?, m.parse::<u64>().ok()?, *s),
        _ => return None,
    };
    let secs: f64 = secs_str.parse().ok()?;
    let total_secs = (days * 86_400 + hours * 3_600 + mins * 60) as f64 + secs;
    if !total_secs.is_finite() || total_secs < 0.0 {
        return None;
    }
    Some((total_secs * 1_000_000.0) as u64)
}

#[cfg(target_os = "macos")]
fn read_self_process_usage() -> (Option<u64>, Option<u64>) {
    let pid = std::process::id().to_string();
    let output = Command::new("ps")
        .args(["-o", "rss=,cputime=", "-p", &pid])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| String::from_utf8(o.stdout).ok());

    let Some(text) = output else {
        return (None, None);
    };
    let mut fields = text.split_whitespace();
    let rss_bytes = fields
        .next()
        .and_then(|s| s.parse::<u64>().ok())
        .map(|kb| kb.saturating_mul(1024));
    let cpu_micros = fields.next().and_then(parse_ps_cputime_micros);
    (rss_bytes, cpu_micros)
}

#[cfg(target_os = "linux")]
fn read_self_process_usage() -> (Option<u64>, Option<u64>) {
    let rss_bytes = std::fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|text| {
            text.lines().find_map(|line| {
                let rest = line.strip_prefix("VmRSS:")?;
                rest.split_whitespace()
                    .next()
                    .and_then(|s| s.parse::<u64>().ok())
                    .map(|kb| kb.saturating_mul(1024))
            })
        });
    let cpu_micros = std::fs::read_to_string("/proc/self/stat")
        .ok()
        .and_then(|text| {
            let after_comm = text.rsplit_once(')')?.1;
            let fields: Vec<&str> = after_comm.split_whitespace().collect();
            let utime = fields.get(11)?.parse::<u64>().ok()?;
            let stime = fields.get(12)?.parse::<u64>().ok()?;
            Some(utime.saturating_add(stime).saturating_mul(10_000))
        });
    (rss_bytes, cpu_micros)
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn read_self_process_usage() -> (Option<u64>, Option<u64>) {
    (None, None)
}

impl MachineMonitorSampler for HostMachineMonitorSampler {
    fn sample(&self) -> PortResult<MachineMonitorSnapshot> {
        let sampled_at_ms = current_epoch_ms();
        let cpu_cores_count = logical_cpu_cores();
        let (effective_memory_bytes, available_memory_bytes, mem_warning) = read_host_memory();
        let (cli_memory_bytes, cli_cpu_micros) = read_self_process_usage();

        let mut warnings = Vec::new();
        if let Some(w) = mem_warning {
            warnings.push(w);
        }

        let (sample_window_ms, cli_cpu_cores, cli_cpu_pct) = {
            let mut guard = self.cli_baseline.lock().expect("mm cpu baseline lock");
            let window = guard.map(|prev| sampled_at_ms.saturating_sub(prev.sampled_at_ms));
            let cores = match (*guard, cli_cpu_micros, window) {
                (Some(prev), Some(curr_micros), Some(win_ms))
                    if win_ms > 0 && curr_micros >= prev.cpu_time_micros =>
                {
                    Some((curr_micros - prev.cpu_time_micros) as f64 / (win_ms as f64 * 1_000.0))
                }
                _ => None,
            };
            let pct = cores.map(|c| (c / f64::from(cpu_cores_count.max(1))) * 100.0);
            if let Some(curr_micros) = cli_cpu_micros {
                *guard = Some(CliCpuBaseline {
                    sampled_at_ms,
                    cpu_time_micros: curr_micros,
                });
            }
            (window, cores, pct)
        };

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
