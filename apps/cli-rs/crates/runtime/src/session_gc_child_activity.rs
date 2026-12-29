//! Process-tree child-process activity detector for idle session GC,
//! matching `apps/cli/src/lib/session-child-process-activity.ts` and
//! `apps/cli/src/monitor/process-tree.ts`.
//!
//! Performs at most one lightweight `ps`-style process-table scan per GC sweep,
//! collects non-root descendant CPU time for each candidate session, and tracks
//! ΔCPU across sweeps to spare sessions running busy child processes (e.g. builds
//! or test watchers) up to `active_child_process_max_idle_ms` (default 2 hours).

use parking_lot::{Mutex, RwLock};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

/// Minimum descendant CPU time delta between two sweeps to count as active work (50 ms).
pub(crate) const DEFAULT_MIN_CHILD_DELTA_CPU_MICROS: u64 = 50_000;
/// Minimum wall-clock gap before a low CPU delta may demote a session to `Inactive` (15 s).
pub(crate) const DEFAULT_MIN_SAMPLE_WINDOW_MS: u64 = 15_000;
/// Discard a previous sample older than this so stale baselines never misclassify a session (5 min).
pub(crate) const DEFAULT_MAX_SAMPLE_AGE_MS: u64 = 5 * 60 * 1_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ChildProcessActivityState {
    Active,
    Pending,
    Inactive,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ProcessTableEntry {
    pub pid: u32,
    pub parent_pid: u32,
    pub process_group_id: Option<u32>,
    pub started_at_ms: i64,
    pub cpu_time_micros: u64,
}

#[derive(Debug, Clone)]
pub(crate) struct ChildProcessProbeTarget {
    pub workspace_id: String,
    pub session_id: String,
    pub last_activity_ms: Option<u64>,
    pub root_pid: Option<u32>,
}

pub(crate) trait ProcessTableProbe: Send + Sync {
    fn read_process_table(&self) -> Result<Vec<ProcessTableEntry>, String>;
}

pub(crate) struct SystemProcessTableProbe;

impl ProcessTableProbe for SystemProcessTableProbe {
    fn read_process_table(&self) -> Result<Vec<ProcessTableEntry>, String> {
        read_system_process_table()
    }
}

#[cfg(unix)]
fn read_system_process_table() -> Result<Vec<ProcessTableEntry>, String> {
    let output = std::process::Command::new("ps")
        .args(["-A", "-o", "pid=,ppid=,pgid=,time=,lstart="])
        .env("LC_ALL", "C")
        .env("LANG", "C")
        .output()
        .map_err(|err| format!("failed to run ps: {err}"))?;
    if !output.status.success() {
        return Err(format!("ps exited with status {}", output.status));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    Ok(parse_posix_ps_output(&stdout))
}

#[cfg(not(unix))]
fn read_system_process_table() -> Result<Vec<ProcessTableEntry>, String> {
    let command = concat!(
        "$ProgressPreference = 'SilentlyContinue'; ",
        "Get-CimInstance -ClassName Win32_Process | ",
        "Select-Object ProcessId,ParentProcessId,KernelModeTime,UserModeTime,",
        "@{Name=\"CreationDateMs\";Expression={if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { 0 }}} | ",
        "ConvertTo-Json -Compress"
    );
    let mut cmd = std::process::Command::new("powershell.exe");
    cmd.args([
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        command,
    ]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let output = cmd
        .output()
        .map_err(|err| format!("failed to run powershell process probe: {err}"))?;
    if !output.status.success() {
        return Err(format!(
            "powershell process probe exited with status {}",
            output.status
        ));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_windows_cim_process_output(&stdout)
}

#[cfg(any(not(unix), test))]
fn json_value_to_u64(value: &serde_json::Value) -> Option<u64> {
    match value {
        serde_json::Value::Number(num) => num.as_u64().or_else(|| {
            num.as_f64()
                .filter(|f| f.is_finite() && *f >= 0.0)
                .map(|f| f as u64)
        }),
        serde_json::Value::String(text) => text.trim().parse::<u64>().ok(),
        _ => None,
    }
}

#[cfg(any(not(unix), test))]
fn json_value_to_i64(value: &serde_json::Value) -> Option<i64> {
    match value {
        serde_json::Value::Number(num) => num
            .as_i64()
            .or_else(|| num.as_f64().filter(|f| f.is_finite()).map(|f| f as i64)),
        serde_json::Value::String(text) => text.trim().parse::<i64>().ok(),
        _ => None,
    }
}

/// Parses `Get-CimInstance Win32_Process | ConvertTo-Json -Compress` output,
/// matching `readWindowsProcessTable` in `apps/cli/src/monitor/process-table.ts`.
#[cfg(any(not(unix), test))]
pub(crate) fn parse_windows_cim_process_output(
    stdout: &str,
) -> Result<Vec<ProcessTableEntry>, String> {
    let trimmed = stdout.trim_start_matches('\u{feff}').trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let parsed: serde_json::Value = serde_json::from_str(trimmed)
        .map_err(|err| format!("invalid windows process table json: {err}"))?;
    let rows: Vec<&serde_json::Value> = match &parsed {
        serde_json::Value::Array(items) => items.iter().collect(),
        serde_json::Value::Object(_) => vec![&parsed],
        _ => return Err("unexpected windows process table json shape".to_owned()),
    };
    let mut entries = Vec::with_capacity(rows.len());
    for row in rows {
        let Some(obj) = row.as_object() else {
            continue;
        };
        let Some(pid) = obj
            .get("ProcessId")
            .and_then(json_value_to_u64)
            .and_then(|v| u32::try_from(v).ok())
        else {
            continue;
        };
        let parent_pid = obj
            .get("ParentProcessId")
            .and_then(json_value_to_u64)
            .and_then(|v| u32::try_from(v).ok())
            .unwrap_or(0);
        let started_at_ms = obj
            .get("CreationDateMs")
            .and_then(json_value_to_i64)
            .unwrap_or(0);
        let kernel_100ns = obj
            .get("KernelModeTime")
            .and_then(json_value_to_u64)
            .unwrap_or(0);
        let user_100ns = obj
            .get("UserModeTime")
            .and_then(json_value_to_u64)
            .unwrap_or(0);
        entries.push(ProcessTableEntry {
            pid,
            parent_pid,
            process_group_id: None,
            started_at_ms,
            cpu_time_micros: kernel_100ns.saturating_add(user_100ns) / 10,
        });
    }
    Ok(entries)
}

/// Parses `ps -A -o pid=,ppid=,pgid=,time=,lstart=` output with `LC_ALL=C`.
pub(crate) fn parse_posix_ps_output(stdout: &str) -> Vec<ProcessTableEntry> {
    let mut entries = Vec::new();
    for raw_line in stdout.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.split_whitespace().collect();
        // pid ppid pgid time Day Mon DD HH:MM:SS YYYY -> at least 9 tokens
        if parts.len() < 9 {
            continue;
        }
        let Ok(pid) = parts[0].parse::<u32>() else {
            continue;
        };
        let Ok(parent_pid) = parts[1].parse::<u32>() else {
            continue;
        };
        let Ok(pgid) = parts[2].parse::<u32>() else {
            continue;
        };
        let Some(cpu_time_micros) = parse_ps_cpu_time_micros(parts[3]) else {
            continue;
        };
        let lstart = parts[4..].join(" ");
        let Some(started_at_ms) = parse_ps_lstart_ms(&lstart) else {
            continue;
        };
        entries.push(ProcessTableEntry {
            pid,
            parent_pid,
            process_group_id: Some(pgid),
            started_at_ms,
            cpu_time_micros,
        });
    }
    entries
}

/// Parses POSIX `ps` `time=` strings: `[[DD-]HH:]MM:SS[.frac]`.
pub(crate) fn parse_ps_cpu_time_micros(raw: &str) -> Option<u64> {
    let (days, rest) = match raw.split_once('-') {
        Some((d, r)) => (d.parse::<u64>().ok()?, r),
        None => (0, raw),
    };
    let parts: Vec<&str> = rest.split(':').collect();
    let (hours, minutes, secs_raw) = match parts.as_slice() {
        [m, s] => (0u64, m.parse::<u64>().ok()?, *s),
        [h, m, s] => (h.parse::<u64>().ok()?, m.parse::<u64>().ok()?, *s),
        _ => return None,
    };
    let (whole_secs, frac_micros) = match secs_raw.split_once('.') {
        Some((w, f)) => {
            let whole = w.parse::<u64>().ok()?;
            let digits: String = f.chars().take(6).collect();
            if digits.is_empty() || !digits.chars().all(|c| c.is_ascii_digit()) {
                return None;
            }
            let padded = format!("{digits:0<6}");
            let micros = padded.parse::<u64>().ok()?;
            (whole, micros)
        }
        None => (secs_raw.parse::<u64>().ok()?, 0),
    };
    let total_secs = days
        .checked_mul(86_400)?
        .checked_add(hours.checked_mul(3_600)?)?
        .checked_add(minutes.checked_mul(60)?)?
        .checked_add(whole_secs)?;
    total_secs.checked_mul(1_000_000)?.checked_add(frac_micros)
}

fn parse_ps_lstart_ms(raw: &str) -> Option<i64> {
    // Example (LC_ALL=C): "Wed Dec 23 21:08:06 2026" or "Wed Dec  3 21:08:06 2026"
    chrono::NaiveDateTime::parse_from_str(raw, "%a %b %e %H:%M:%S %Y")
        .ok()
        .map(|dt| dt.and_utc().timestamp_millis())
}

/// Collects per-PID CPU times for non-root descendant processes owned by each session.
/// Root ACP processes themselves are excluded so idle agent housekeeping does not count
/// as active background child work.
pub(crate) fn collect_descendant_process_cpu(
    entries: &[ProcessTableEntry],
    roots: &[((String, String), u32)],
) -> BTreeMap<(String, String), BTreeMap<u32, u64>> {
    let mut descendants: BTreeMap<(String, String), BTreeMap<u32, u64>> = BTreeMap::new();
    let mut owner_by_root_pid: BTreeMap<u32, (String, String)> = BTreeMap::new();
    for (key, root_pid) in roots {
        descendants.entry(key.clone()).or_default();
        owner_by_root_pid
            .entry(*root_pid)
            .or_insert_with(|| key.clone());
    }
    let entry_by_pid: BTreeMap<u32, &ProcessTableEntry> =
        entries.iter().map(|e| (e.pid, e)).collect();

    for entry in entries {
        if owner_by_root_pid.contains_key(&entry.pid) {
            continue;
        }
        if let Some(owner) = resolve_owner(entry, &entry_by_pid, &owner_by_root_pid)
            && let Some(map) = descendants.get_mut(&owner)
        {
            map.insert(entry.pid, entry.cpu_time_micros);
        }
    }
    descendants
}

fn resolve_owner(
    entry: &ProcessTableEntry,
    entry_by_pid: &BTreeMap<u32, &ProcessTableEntry>,
    owner_by_root_pid: &BTreeMap<u32, (String, String)>,
) -> Option<(String, String)> {
    if let Some(direct) = owner_by_root_pid.get(&entry.pid) {
        return Some(direct.clone());
    }
    if let Some(pgid) = entry.process_group_id
        && let Some(group_owner) = owner_by_root_pid.get(&pgid)
    {
        return Some(group_owner.clone());
    }

    let mut seen = BTreeSet::from([entry.pid]);
    let mut child = entry;
    while child.parent_pid > 0 && !seen.contains(&child.parent_pid) {
        seen.insert(child.parent_pid);
        let parent = entry_by_pid.get(&child.parent_pid)?;
        if parent.started_at_ms > child.started_at_ms {
            return None;
        }
        if let Some(parent_owner) = owner_by_root_pid.get(&parent.pid) {
            return Some(parent_owner.clone());
        }
        child = parent;
    }
    None
}

#[derive(Debug, Clone)]
struct StoredSample {
    descendant_cpu_by_pid: BTreeMap<u32, u64>,
    sampled_at_ms: u64,
    last_activity_ms: Option<u64>,
    last_state: ChildProcessActivityState,
}

fn compute_delta_cpu_micros(prev: &BTreeMap<u32, u64>, next: &BTreeMap<u32, u64>) -> u64 {
    let mut delta = 0u64;
    for (pid, cpu_micros) in next {
        let added = match prev.get(pid) {
            Some(prev_cpu) => cpu_micros.saturating_sub(*prev_cpu),
            None => *cpu_micros,
        };
        delta = delta.saturating_add(added);
    }
    delta
}

pub(crate) struct SessionChildProcessActivityTracker {
    samples: Mutex<BTreeMap<(String, String), StoredSample>>,
    probe: RwLock<Arc<dyn ProcessTableProbe>>,
    min_delta_cpu_micros: u64,
    min_sample_window_ms: u64,
    max_sample_age_ms: u64,
}

impl SessionChildProcessActivityTracker {
    pub(crate) fn new() -> Self {
        Self {
            samples: Mutex::new(BTreeMap::new()),
            probe: RwLock::new(Arc::new(SystemProcessTableProbe)),
            min_delta_cpu_micros: DEFAULT_MIN_CHILD_DELTA_CPU_MICROS,
            min_sample_window_ms: DEFAULT_MIN_SAMPLE_WINDOW_MS,
            max_sample_age_ms: DEFAULT_MAX_SAMPLE_AGE_MS,
        }
    }

    #[cfg(test)]
    pub(crate) fn set_probe_for_test(&self, probe: Arc<dyn ProcessTableProbe>) {
        *self.probe.write() = probe;
        self.samples.lock().clear();
    }

    pub(crate) fn forget_session(&self, workspace_id: &str, session_id: &str) {
        self.samples
            .lock()
            .remove(&(workspace_id.to_owned(), session_id.to_owned()));
    }

    /// Probes all candidate sessions in a single process-table scan.
    pub(crate) fn probe_sessions(
        &self,
        targets: &[ChildProcessProbeTarget],
        sampled_at_ms: u64,
    ) -> BTreeMap<(String, String), ChildProcessActivityState> {
        let mut results = BTreeMap::new();
        if targets.is_empty() {
            return results;
        }

        let mut tree_targets: Vec<(&ChildProcessProbeTarget, u32)> = Vec::new();
        for target in targets {
            let key = (target.workspace_id.clone(), target.session_id.clone());
            match target.root_pid {
                Some(pid) if pid > 0 => tree_targets.push((target, pid)),
                _ => {
                    self.samples.lock().remove(&key);
                    results.insert(key, ChildProcessActivityState::Inactive);
                }
            }
        }
        if tree_targets.is_empty() {
            return results;
        }

        let probe = self.probe.read().clone();
        let entries = match probe.read_process_table() {
            Ok(entries) => entries,
            Err(err) => {
                lody_telemetry::tracing::debug!(
                    error = %err,
                    "child process table probe failed"
                );
                for (target, _) in tree_targets {
                    results.insert(
                        (target.workspace_id.clone(), target.session_id.clone()),
                        ChildProcessActivityState::Unknown,
                    );
                }
                return results;
            }
        };

        let roots: Vec<((String, String), u32)> = tree_targets
            .iter()
            .map(|(t, pid)| ((t.workspace_id.clone(), t.session_id.clone()), *pid))
            .collect();
        let descendants_by_session = collect_descendant_process_cpu(&entries, &roots);

        let mut samples = self.samples.lock();
        for (target, _) in tree_targets {
            let key = (target.workspace_id.clone(), target.session_id.clone());
            let Some(descendants) = descendants_by_session.get(&key) else {
                samples.remove(&key);
                results.insert(key, ChildProcessActivityState::Inactive);
                continue;
            };
            if descendants.is_empty() {
                samples.remove(&key);
                results.insert(key, ChildProcessActivityState::Inactive);
                continue;
            }
            let state = self.evaluate_sample_locked(
                &mut samples,
                key.clone(),
                descendants.clone(),
                sampled_at_ms,
                target.last_activity_ms,
            );
            results.insert(key, state);
        }
        results
    }

    fn evaluate_sample_locked(
        &self,
        samples: &mut BTreeMap<(String, String), StoredSample>,
        key: (String, String),
        descendant_cpu_by_pid: BTreeMap<u32, u64>,
        sampled_at_ms: u64,
        last_activity_ms: Option<u64>,
    ) -> ChildProcessActivityState {
        let previous = samples.get(&key);
        let elapsed_ms = previous.and_then(|prev| sampled_at_ms.checked_sub(prev.sampled_at_ms));
        let delta_cpu = match (previous, elapsed_ms) {
            (Some(prev), Some(elapsed))
                if prev.last_activity_ms == last_activity_ms
                    && elapsed <= self.max_sample_age_ms =>
            {
                Some((
                    compute_delta_cpu_micros(&prev.descendant_cpu_by_pid, &descendant_cpu_by_pid),
                    elapsed,
                    prev.last_state,
                ))
            }
            _ => None,
        };

        let Some((delta_cpu_micros, elapsed_ms, prev_state)) = delta_cpu else {
            samples.insert(
                key,
                StoredSample {
                    descendant_cpu_by_pid,
                    sampled_at_ms,
                    last_activity_ms,
                    last_state: ChildProcessActivityState::Pending,
                },
            );
            return ChildProcessActivityState::Pending;
        };

        if delta_cpu_micros >= self.min_delta_cpu_micros {
            samples.insert(
                key,
                StoredSample {
                    descendant_cpu_by_pid,
                    sampled_at_ms,
                    last_activity_ms,
                    last_state: ChildProcessActivityState::Active,
                },
            );
            return ChildProcessActivityState::Active;
        }

        if elapsed_ms < self.min_sample_window_ms {
            return prev_state;
        }

        samples.insert(
            key,
            StoredSample {
                descendant_cpu_by_pid,
                sampled_at_ms,
                last_activity_ms,
                last_state: ChildProcessActivityState::Inactive,
            },
        );
        ChildProcessActivityState::Inactive
    }
}
