use crate::kernel_action_exec::SessionSlot;
use crate::loro_session_runner::LoroSessionRunner;
#[cfg(test)]
use crate::session_gc_child_activity::ProcessTableProbe;
use crate::session_gc_child_activity::{
    ChildProcessActivityState, ChildProcessProbeTarget, SessionChildProcessActivityTracker,
};
use lody_kernel::{NativeSessionActivity, SessionPhase};
use lody_ports::WorkspaceId;
use parking_lot::RwLock;
use std::sync::Arc;
use std::time::Duration;
use sysinfo::{MemoryRefreshKind, System};

const GIB: u64 = 1024 * 1024 * 1024;
const WINDOWS_COMMIT_THRESHOLD_FLOOR_BYTES: u64 = 512 * 1024 * 1024;
const WINDOWS_COMMIT_THRESHOLD_CEILING_BYTES: u64 = 2 * GIB;
const WINDOWS_COMMIT_REFUSAL_FLOOR_BYTES: u64 = 200 * 1024 * 1024;
const DEFAULT_PSI_STALL_AVG10: f64 = 10.0;
const DEFAULT_CGROUP_HARD_FLOOR_BYTES: u64 = 128 * 1024 * 1024;
pub(crate) const DARWIN_PRESSURE_WARNING: u32 = 2;
pub(crate) const DARWIN_PRESSURE_CRITICAL: u32 = 4;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MemoryPressurePlatform {
    Darwin,
    Linux,
    Windows,
}

impl MemoryPressurePlatform {
    pub(crate) fn current() -> Self {
        if cfg!(target_os = "macos") {
            Self::Darwin
        } else if cfg!(target_os = "windows") {
            Self::Windows
        } else {
            Self::Linux
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MemoryPressureReason {
    Physical,
    Commit,
    PhysicalAndCommit,
    DarwinPressureWarning,
    DarwinPressureCritical,
    CgroupLowHeadroom,
    CgroupStalled,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct CgroupMemoryState {
    pub path: String,
    pub current_bytes: u64,
    pub max_bytes: u64,
    pub hard_headroom_bytes: u64,
    pub reclaimable_bytes: u64,
    pub psi_some_avg10: Option<f64>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct MemoryPressureSnapshot {
    pub available_memory_bytes: u64,
    pub host_available_bytes: Option<u64>,
    pub memory_pressure_level: Option<u32>,
    pub cgroup: Option<CgroupMemoryState>,
    pub available_commit_bytes: Option<u64>,
    pub commit_growth_bytes: Option<u64>,
    pub effective_available_commit_bytes: Option<u64>,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct MemoryPressureThresholds {
    pub platform: MemoryPressurePlatform,
    pub threshold_bytes: u64,
    pub commit_threshold_bytes: u64,
    pub commit_refusal_floor_bytes: u64,
    pub psi_stall_avg10: f64,
    pub cgroup_hard_floor_bytes: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct MemoryPressureVerdict {
    pub evict: bool,
    pub block: bool,
    pub reason: Option<MemoryPressureReason>,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct MemoryPressureEvictionResult {
    pub available_memory_bytes: u64,
    pub threshold_bytes: u64,
    pub had_memory_pressure: bool,
    pub still_under_pressure: bool,
    pub evicted_session_ids: Vec<String>,
    pub pressure_reason: Option<MemoryPressureReason>,
    pub cgroup: Option<CgroupMemoryState>,
    pub host_available_bytes: Option<u64>,
    pub available_commit_bytes: Option<u64>,
    pub commit_growth_bytes: Option<u64>,
    pub effective_available_commit_bytes: Option<u64>,
    pub commit_refusal_floor_bytes: Option<u64>,
}

/// Formats a user-facing refusal message matching TS `formatMemoryPressureFailureMessage`
/// in `apps/cli/src/session/session-execution-service.ts`.
pub(crate) fn format_memory_pressure_failure_message(
    result: &MemoryPressureEvictionResult,
) -> String {
    if result.pressure_reason == Some(MemoryPressureReason::DarwinPressureCritical) {
        return "The machine is at critical memory pressure — macOS is reclaiming memory and terminating processes to keep up. The turn was not started; free memory and retry.".to_string();
    }

    let mb = |bytes: u64| format!("{}MB", (bytes as f64 / (1024.0 * 1024.0)).round() as u64);

    if let (Some(_effective), Some(floor)) = (
        result.effective_available_commit_bytes,
        result.commit_refusal_floor_bytes,
    ) {
        return format!(
            "The machine has run out of committable memory: {} below the commit limit plus {} the page file can still grow, under the {} minimum. The turn was not started; close some programs, or let Windows manage the page file size (or raise its maximum), and retry.",
            mb(result.available_commit_bytes.unwrap_or(0)),
            mb(result.commit_growth_bytes.unwrap_or(0)),
            mb(floor),
        );
    }

    let available_mb = mb(result.available_memory_bytes);
    let margin_mb = mb(result.threshold_bytes);

    if let Some(cgroup) = &result.cgroup {
        let host_text = result
            .host_available_bytes
            .map(|h| format!("host available {}, ", mb(h)))
            .unwrap_or_default();
        let stall_text = match cgroup.psi_some_avg10 {
            Some(avg10) => format!("stalled {avg10}% of the last 10s on reclaim"),
            None => "PSI unavailable; hard headroom is below the floor".to_string(),
        };
        return format!(
            "The machine is under memory pressure and {stall_text}. cgroup {}: {} of {} used, {} unused plus {} reclaimable cache/slab; {host_text}safety margin {margin_mb}. The turn was not started; free memory and retry.",
            cgroup.path,
            mb(cgroup.current_bytes),
            mb(cgroup.max_bytes),
            mb(cgroup.hard_headroom_bytes),
            mb(cgroup.reclaimable_bytes),
        );
    }

    format!(
        "The machine is under memory pressure ({available_mb} available, safety margin {margin_mb}). The turn was not started; free memory and retry."
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GcPurpose {
    Idle,
    MemoryPressure,
}

#[derive(Debug, Clone)]
pub(crate) struct SessionGcConfig {
    pub enabled: bool,
    pub idle_timeout_ms: u64,
    pub sweep_interval_ms: u64,
    pub native_background_max_idle_ms: u64,
    pub active_child_process_max_idle_ms: u64,
    pub memory_threshold_bytes: u64,
    pub max_evictions_per_call: usize,
    pub pressure_recheck_attempts: usize,
    pub pressure_recheck_delay_ms: u64,
    pub platform: MemoryPressurePlatform,
}

impl SessionGcConfig {
    pub(crate) fn from_env() -> Self {
        let env_cfg = lody_env::SessionGcEnvConfig::from_process();
        let memory_threshold_bytes = env_cfg
            .memory_threshold_bytes_override
            .unwrap_or_else(default_memory_threshold_bytes);
        Self {
            enabled: env_cfg.enabled,
            idle_timeout_ms: env_cfg.idle_timeout_ms,
            sweep_interval_ms: env_cfg.sweep_interval_ms,
            native_background_max_idle_ms: env_cfg.native_background_max_idle_ms,
            active_child_process_max_idle_ms: env_cfg.active_child_process_max_idle_ms,
            memory_threshold_bytes,
            max_evictions_per_call: env_cfg.max_evictions_per_call,
            pressure_recheck_attempts: env_cfg.pressure_recheck_attempts,
            pressure_recheck_delay_ms: env_cfg.pressure_recheck_delay_ms,
            platform: MemoryPressurePlatform::current(),
        }
    }

    pub(crate) fn thresholds(&self) -> MemoryPressureThresholds {
        MemoryPressureThresholds {
            platform: self.platform,
            threshold_bytes: self.memory_threshold_bytes,
            commit_threshold_bytes: self.memory_threshold_bytes.clamp(
                WINDOWS_COMMIT_THRESHOLD_FLOOR_BYTES,
                WINDOWS_COMMIT_THRESHOLD_CEILING_BYTES,
            ),
            commit_refusal_floor_bytes: WINDOWS_COMMIT_REFUSAL_FLOOR_BYTES,
            psi_stall_avg10: DEFAULT_PSI_STALL_AVG10,
            cgroup_hard_floor_bytes: DEFAULT_CGROUP_HARD_FLOOR_BYTES,
        }
    }
}

pub(crate) trait MemoryPressureProbe: Send + Sync {
    fn sample(&self) -> MemoryPressureSnapshot;
}

pub(crate) struct SystemMemoryPressureProbe;

impl MemoryPressureProbe for SystemMemoryPressureProbe {
    fn sample(&self) -> MemoryPressureSnapshot {
        sample_system_memory_pressure()
    }
}

pub(crate) struct SessionGcState {
    pub config: RwLock<SessionGcConfig>,
    pub probe: RwLock<Arc<dyn MemoryPressureProbe>>,
    pub child_activity: Arc<SessionChildProcessActivityTracker>,
    pub loop_started: std::sync::atomic::AtomicBool,
}

impl SessionGcState {
    pub(crate) fn new() -> Self {
        Self {
            config: RwLock::new(SessionGcConfig::from_env()),
            probe: RwLock::new(Arc::new(SystemMemoryPressureProbe)),
            child_activity: Arc::new(SessionChildProcessActivityTracker::new()),
            loop_started: std::sync::atomic::AtomicBool::new(false),
        }
    }
}

fn default_memory_threshold_bytes() -> u64 {
    let effective = effective_memory_limit_bytes();
    let ten_percent = effective / 10;
    ten_percent.clamp(GIB, 4 * GIB)
}

fn effective_memory_limit_bytes() -> u64 {
    let mut sys = System::new();
    sys.refresh_memory_specifics(MemoryRefreshKind::nothing().with_ram());
    let host_total = sys.total_memory();
    #[cfg(target_os = "linux")]
    if let Some(cgroup_max) = read_linux_cgroup_v2_max()
        && cgroup_max > 0
    {
        return if host_total > 0 {
            host_total.min(cgroup_max)
        } else {
            cgroup_max
        };
    }
    if host_total > 0 { host_total } else { 4 * GIB }
}

/// Pure memory-pressure decision matching TS `evaluateMemoryPressure` in
/// `apps/cli/src/lib/session-gc-manager.ts`.
pub(crate) fn evaluate_memory_pressure(
    snapshot: &MemoryPressureSnapshot,
    thresholds: &MemoryPressureThresholds,
) -> MemoryPressureVerdict {
    match thresholds.platform {
        MemoryPressurePlatform::Darwin => {
            if snapshot.memory_pressure_level == Some(DARWIN_PRESSURE_CRITICAL) {
                return MemoryPressureVerdict {
                    evict: true,
                    block: true,
                    reason: Some(MemoryPressureReason::DarwinPressureCritical),
                };
            }
            if snapshot.memory_pressure_level == Some(DARWIN_PRESSURE_WARNING) {
                return MemoryPressureVerdict {
                    evict: true,
                    block: false,
                    reason: Some(MemoryPressureReason::DarwinPressureWarning),
                };
            }
            MemoryPressureVerdict {
                evict: false,
                block: false,
                reason: None,
            }
        }
        MemoryPressurePlatform::Windows => {
            let physical_low = snapshot.available_memory_bytes < thresholds.threshold_bytes;
            let commit_low = snapshot
                .available_commit_bytes
                .is_some_and(|c| c < thresholds.commit_threshold_bytes);
            let commit_exhausted = snapshot
                .effective_available_commit_bytes
                .is_some_and(|c| c < thresholds.commit_refusal_floor_bytes);
            if commit_exhausted {
                return MemoryPressureVerdict {
                    evict: true,
                    block: true,
                    reason: Some(if physical_low {
                        MemoryPressureReason::PhysicalAndCommit
                    } else {
                        MemoryPressureReason::Commit
                    }),
                };
            }
            let reason = match (physical_low, commit_low) {
                (true, true) => Some(MemoryPressureReason::PhysicalAndCommit),
                (true, false) => Some(MemoryPressureReason::Physical),
                (false, true) => Some(MemoryPressureReason::Commit),
                (false, false) => None,
            };
            MemoryPressureVerdict {
                evict: reason.is_some(),
                block: false,
                reason,
            }
        }
        MemoryPressurePlatform::Linux => {
            if let Some(cgroup) = &snapshot.cgroup {
                let host_low = snapshot
                    .host_available_bytes
                    .is_some_and(|h| h < thresholds.threshold_bytes);
                let cgroup_low = cgroup
                    .hard_headroom_bytes
                    .saturating_add(cgroup.reclaimable_bytes)
                    < thresholds.threshold_bytes;
                let stalled = match cgroup.psi_some_avg10 {
                    Some(avg10) => avg10 >= thresholds.psi_stall_avg10,
                    None => cgroup.hard_headroom_bytes < thresholds.cgroup_hard_floor_bytes,
                };
                if host_low || (cgroup_low && stalled) {
                    return MemoryPressureVerdict {
                        evict: true,
                        block: true,
                        reason: Some(if stalled {
                            MemoryPressureReason::CgroupStalled
                        } else {
                            MemoryPressureReason::Physical
                        }),
                    };
                }
                if cgroup_low {
                    return MemoryPressureVerdict {
                        evict: true,
                        block: false,
                        reason: Some(MemoryPressureReason::CgroupLowHeadroom),
                    };
                }
                return MemoryPressureVerdict {
                    evict: false,
                    block: false,
                    reason: None,
                };
            }
            let physical_pressure = snapshot.available_memory_bytes < thresholds.threshold_bytes;
            let reason = physical_pressure.then_some(MemoryPressureReason::Physical);
            MemoryPressureVerdict {
                evict: reason.is_some(),
                block: reason.is_some(),
                reason,
            }
        }
    }
}

fn sample_system_memory_pressure() -> MemoryPressureSnapshot {
    let mut sys = System::new();
    sys.refresh_memory_specifics(MemoryRefreshKind::nothing().with_ram());
    let total = sys.total_memory();
    let available = if total > 0 {
        sys.available_memory().min(total)
    } else {
        u64::MAX
    };

    #[cfg(target_os = "macos")]
    {
        MemoryPressureSnapshot {
            available_memory_bytes: available,
            host_available_bytes: Some(available),
            memory_pressure_level: read_darwin_memory_pressure_level(),
            cgroup: None,
            available_commit_bytes: None,
            commit_growth_bytes: None,
            effective_available_commit_bytes: None,
        }
    }

    #[cfg(target_os = "linux")]
    {
        let cgroup = read_linux_cgroup_v2_state();
        MemoryPressureSnapshot {
            available_memory_bytes: available,
            host_available_bytes: Some(available),
            memory_pressure_level: None,
            cgroup,
            available_commit_bytes: None,
            commit_growth_bytes: None,
            effective_available_commit_bytes: None,
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        MemoryPressureSnapshot {
            available_memory_bytes: available,
            host_available_bytes: Some(available),
            memory_pressure_level: None,
            cgroup: None,
            available_commit_bytes: None,
            commit_growth_bytes: None,
            effective_available_commit_bytes: None,
        }
    }
}

#[cfg(target_os = "macos")]
fn read_darwin_memory_pressure_level() -> Option<u32> {
    let output = std::process::Command::new("/usr/sbin/sysctl")
        .args(["-n", "kern.memorystatus_vm_pressure_level"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    String::from_utf8_lossy(&output.stdout)
        .trim()
        .parse::<u32>()
        .ok()
}

#[cfg(target_os = "linux")]
fn read_linux_cgroup_v2_dir() -> Option<std::path::PathBuf> {
    let raw = std::fs::read_to_string("/proc/self/cgroup").ok()?;
    for line in raw.lines() {
        if let Some(rel) = line.strip_prefix("0::") {
            let trimmed = rel.trim().trim_start_matches('/');
            return Some(std::path::Path::new("/sys/fs/cgroup").join(trimmed));
        }
    }
    None
}

#[cfg(target_os = "linux")]
fn read_linux_cgroup_v2_max() -> Option<u64> {
    let dir = read_linux_cgroup_v2_dir()?;
    let raw = std::fs::read_to_string(dir.join("memory.max")).ok()?;
    let trimmed = raw.trim();
    if trimmed == "max" {
        return None;
    }
    trimmed.parse::<u64>().ok()
}

#[cfg(target_os = "linux")]
fn read_linux_cgroup_v2_state() -> Option<CgroupMemoryState> {
    let dir = read_linux_cgroup_v2_dir()?;
    let max_bytes = read_linux_cgroup_v2_max()?;
    let current_bytes = std::fs::read_to_string(dir.join("memory.current"))
        .ok()?
        .trim()
        .parse::<u64>()
        .ok()?;
    let mut reclaimable_bytes = 0u64;
    if let Ok(stat) = std::fs::read_to_string(dir.join("memory.stat")) {
        for line in stat.lines() {
            let mut parts = line.split_whitespace();
            let Some(key) = parts.next() else { continue };
            let Some(val) = parts.next().and_then(|v| v.parse::<u64>().ok()) else {
                continue;
            };
            if key == "inactive_file" || key == "slab_reclaimable" {
                reclaimable_bytes = reclaimable_bytes.saturating_add(val);
            }
        }
    }
    let psi_some_avg10 = std::fs::read_to_string(dir.join("memory.pressure"))
        .ok()
        .and_then(|content| {
            content.lines().find_map(|line| {
                if !line.starts_with("some ") {
                    return None;
                }
                line.split_whitespace().find_map(|tok| {
                    tok.strip_prefix("avg10=")
                        .and_then(|v| v.parse::<f64>().ok())
                })
            })
        });
    Some(CgroupMemoryState {
        path: dir.display().to_string(),
        current_bytes,
        max_bytes,
        hard_headroom_bytes: max_bytes.saturating_sub(current_bytes),
        reclaimable_bytes,
        psi_some_avg10,
    })
}

fn slot_has_background_work(guard: &SessionSlot, now_ms: u64) -> bool {
    match guard.state.native_activity {
        NativeSessionActivity::Background => true,
        NativeSessionActivity::Unsupported => guard.state.has_live_out_of_turn_work(now_ms),
        NativeSessionActivity::Idle
        | NativeSessionActivity::Running
        | NativeSessionActivity::RequiresAction => false,
    }
}

struct GcCandidate {
    workspace_id: String,
    session_id: String,
    idle_ms: u64,
    last_activity_ms: Option<u64>,
    root_pid: Option<u32>,
    deprioritized: bool,
}

impl LoroSessionRunner {
    #[cfg(test)]
    pub(crate) fn set_gc_config_for_test(&self, config: SessionGcConfig) {
        *self.gc_state.config.write() = config;
    }

    #[cfg(test)]
    pub(crate) fn set_memory_probe_for_test(&self, probe: Arc<dyn MemoryPressureProbe>) {
        *self.gc_state.probe.write() = probe;
    }

    #[cfg(test)]
    pub(crate) fn set_process_table_probe_for_test(&self, probe: Arc<dyn ProcessTableProbe>) {
        self.gc_state.child_activity.set_probe_for_test(probe);
    }

    /// Starts the periodic idle-session sweep loop once per runner when GC is enabled.
    pub(crate) fn start_idle_gc_loop(&self, handle: &tokio::runtime::Handle) {
        let cfg = self.gc_state.config.read().clone();
        if !cfg.enabled || cfg.sweep_interval_ms == 0 {
            return;
        }
        if self
            .gc_state
            .loop_started
            .swap(true, std::sync::atomic::Ordering::SeqCst)
        {
            return;
        }
        let runner = self.clone();
        let interval_ms = cfg.sweep_interval_ms.max(1_000);
        self.spawn_tracked_service(handle, "runtime.session_idle_gc", move |cancel| {
            let runner = runner.clone();
            async move {
                let mut interval = tokio::time::interval(Duration::from_millis(interval_ms));
                interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                // Skip immediate tick at startup.
                interval.tick().await;
                loop {
                    tokio::select! {
                        _ = cancel.cancelled() => break,
                        _ = interval.tick() => {
                            drop(runner.sweep_idle_sessions().await);
                        }
                    }
                }
            }
        });
    }

    fn is_slot_eligible_for_gc(
        &self,
        workspace_id: &str,
        session_id: &str,
        guard: &SessionSlot,
        now_ms: u64,
        cfg: &SessionGcConfig,
        purpose: GcPurpose,
    ) -> Option<(u64, bool)> {
        if guard.warm.is_none() || guard.ownership_lost || guard.state.is_archived() {
            return None;
        }
        if guard.drain_active
            || guard.in_flight_turn_id.is_some()
            || guard.state.is_busy()
            || guard.queued_inputs > 0
            || !guard.pending_perm_meta.is_empty()
            || guard.has_live_async_elicitations()
            || matches!(
                &guard.state.phase,
                SessionPhase::Running(running) if !running.pending_permissions.is_empty()
            )
        {
            return None;
        }
        if self.has_rpc_pending_turn(workspace_id, session_id)
            || self.goal_prompt_controls.lock().contains_key(session_id)
        {
            return None;
        }
        if guard.state.native_activity == NativeSessionActivity::Running {
            return None;
        }
        let last_activity = guard.last_activity_ms?;
        let idle_ms = now_ms.saturating_sub(last_activity);
        let has_bg_work = slot_has_background_work(guard, now_ms);
        match purpose {
            GcPurpose::Idle => {
                if idle_ms < cfg.idle_timeout_ms {
                    return None;
                }
                if has_bg_work && idle_ms < cfg.native_background_max_idle_ms {
                    return None;
                }
            }
            GcPurpose::MemoryPressure => {
                if idle_ms == 0 {
                    return None;
                }
            }
        }
        Some((idle_ms, has_bg_work))
    }

    async fn evict_idle_slot(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        cfg: &SessionGcConfig,
        purpose: GcPurpose,
    ) -> bool {
        let Some(slot) = self
            .slots
            .lock()
            .get(&(workspace_id.0.clone(), session_id.to_string()))
            .cloned()
        else {
            return false;
        };
        let retire_lock = Arc::clone(&slot.lock().retire_lock);
        let _retire_guard = retire_lock.lock().await;
        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
        let (idle_pump, warm, drained_async) = {
            let mut guard = slot.lock();
            if self
                .is_slot_eligible_for_gc(&workspace_id.0, session_id, &guard, now_ms, cfg, purpose)
                .is_none()
            {
                return false;
            }
            // Take the idle pump and warm agent out under the same guard as the eligibility
            // check so a newly arriving turn never shares a retiring agent process.
            let idle_pump = guard.idle_pump.take();
            let warm = guard.warm.take();
            let drained_async = guard.drain_async_elicitations_for_agent(None);
            guard.resolved_workdir = None;
            drop(guard.worktree_lease.take());
            (idle_pump, warm, drained_async)
        };
        if !drained_async.is_empty() {
            crate::session_history_sink::spawn_cancel_async_elicitations(drained_async);
        }
        if let Some(pump) = idle_pump {
            pump.stop_notify.notify_one();
            drop(pump.join.await);
        }
        if let Some(warm) = warm {
            let port = Arc::clone(&warm.port);
            drop(tokio::task::spawn_blocking(move || port.terminate()).await);
        }
        // Re-check idleness using the same lock order as `schedule_session_drain`
        // (`self.slots` then `slot`) before removing the slot from the map.
        let key = (workspace_id.0.clone(), session_id.to_string());
        let mut slots = self.slots.lock();
        if let Some(current) = slots.get(&key)
            && Arc::ptr_eq(current, &slot)
        {
            let guard = current.lock();
            let still_idle = guard.warm.is_none()
                && !guard.drain_active
                && guard.in_flight_turn_id.is_none()
                && !guard.state.is_busy()
                && guard.queued_inputs == 0
                && guard.pending_perm_meta.is_empty()
                && !guard.has_live_async_elicitations()
                && !self.has_rpc_pending_turn(&workspace_id.0, session_id);
            drop(guard);
            if still_idle {
                slots.remove(&key);
            }
        }
        self.gc_state
            .child_activity
            .forget_session(&workspace_id.0, session_id);
        true
    }

    /// Periodic sweep: closes warm agent processes for sessions idle longer than `idle_timeout_ms`
    /// without archiving the session or touching terminals/previews.
    pub(crate) async fn sweep_idle_sessions(&self) -> Vec<String> {
        let cfg = self.gc_state.config.read().clone();
        if !cfg.enabled {
            return Vec::new();
        }
        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
        let mut candidates: Vec<GcCandidate> = {
            let slots = self.slots.lock();
            slots
                .iter()
                .filter_map(|((ws, sid), slot)| {
                    let guard = slot.lock();
                    let (idle_ms, deprioritized) = self.is_slot_eligible_for_gc(
                        ws,
                        sid,
                        &guard,
                        now_ms,
                        &cfg,
                        GcPurpose::Idle,
                    )?;
                    let root_pid = guard.warm.as_ref().and_then(|w| w.port.process_id());
                    Some(GcCandidate {
                        workspace_id: ws.clone(),
                        session_id: sid.clone(),
                        idle_ms,
                        last_activity_ms: guard.last_activity_ms,
                        root_pid,
                        deprioritized,
                    })
                })
                .collect()
        };
        let probe_targets: Vec<ChildProcessProbeTarget> = candidates
            .iter()
            .filter(|c| c.idle_ms < cfg.active_child_process_max_idle_ms)
            .map(|c| ChildProcessProbeTarget {
                workspace_id: c.workspace_id.clone(),
                session_id: c.session_id.clone(),
                last_activity_ms: c.last_activity_ms,
                root_pid: c.root_pid,
            })
            .collect();
        if !probe_targets.is_empty() {
            let tracker = Arc::clone(&self.gc_state.child_activity);
            let child_states =
                tokio::task::spawn_blocking(move || tracker.probe_sessions(&probe_targets, now_ms))
                    .await
                    .unwrap_or_default();
            candidates.retain(|cand| {
                let key = (cand.workspace_id.clone(), cand.session_id.clone());
                !matches!(
                    child_states.get(&key),
                    Some(
                        ChildProcessActivityState::Active
                            | ChildProcessActivityState::Pending
                            | ChildProcessActivityState::Unknown
                    )
                )
            });
        }
        candidates.sort_by_key(|a| std::cmp::Reverse(a.idle_ms));
        let mut evicted = Vec::new();
        for cand in candidates {
            if self
                .evict_idle_slot(
                    &WorkspaceId(cand.workspace_id),
                    &cand.session_id,
                    &cfg,
                    GcPurpose::Idle,
                )
                .await
            {
                evicted.push(cand.session_id);
            }
        }
        evicted
    }

    /// Reclaims idle sessions under memory pressure before starting a new agent process,
    /// matching TS `evictForMemoryPressure` semantics.
    pub(crate) async fn evict_for_memory_pressure(
        &self,
        exclude_session_id: Option<&str>,
    ) -> MemoryPressureEvictionResult {
        let cfg = self.gc_state.config.read().clone();
        if !cfg.enabled {
            return MemoryPressureEvictionResult {
                available_memory_bytes: 0,
                threshold_bytes: cfg.memory_threshold_bytes,
                had_memory_pressure: false,
                still_under_pressure: false,
                evicted_session_ids: Vec::new(),
                pressure_reason: None,
                cgroup: None,
                host_available_bytes: None,
                available_commit_bytes: None,
                commit_growth_bytes: None,
                effective_available_commit_bytes: None,
                commit_refusal_floor_bytes: None,
            };
        }
        let thresholds = cfg.thresholds();
        let probe = self.gc_state.probe.read().clone();
        let mut snapshot = probe.sample();
        let mut verdict = evaluate_memory_pressure(&snapshot, &thresholds);
        if !verdict.evict {
            return build_eviction_result(&snapshot, &thresholds, false, verdict, Vec::new());
        }

        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
        let mut candidates: Vec<GcCandidate> = {
            let slots = self.slots.lock();
            slots
                .iter()
                .filter_map(|((ws, sid), slot)| {
                    if exclude_session_id == Some(sid.as_str()) {
                        return None;
                    }
                    let guard = slot.lock();
                    let (idle_ms, deprioritized) = self.is_slot_eligible_for_gc(
                        ws,
                        sid,
                        &guard,
                        now_ms,
                        &cfg,
                        GcPurpose::MemoryPressure,
                    )?;
                    let root_pid = guard.warm.as_ref().and_then(|w| w.port.process_id());
                    Some(GcCandidate {
                        workspace_id: ws.clone(),
                        session_id: sid.clone(),
                        idle_ms,
                        last_activity_ms: guard.last_activity_ms,
                        root_pid,
                        deprioritized,
                    })
                })
                .collect()
        };
        let probe_targets: Vec<ChildProcessProbeTarget> = candidates
            .iter()
            .filter(|c| !c.deprioritized && c.root_pid.is_some())
            .map(|c| ChildProcessProbeTarget {
                workspace_id: c.workspace_id.clone(),
                session_id: c.session_id.clone(),
                last_activity_ms: c.last_activity_ms,
                root_pid: c.root_pid,
            })
            .collect();
        if !probe_targets.is_empty() {
            let tracker = Arc::clone(&self.gc_state.child_activity);
            let child_states =
                tokio::task::spawn_blocking(move || tracker.probe_sessions(&probe_targets, now_ms))
                    .await
                    .unwrap_or_default();
            for cand in &mut candidates {
                let key = (cand.workspace_id.clone(), cand.session_id.clone());
                if matches!(
                    child_states.get(&key),
                    Some(ChildProcessActivityState::Active | ChildProcessActivityState::Pending)
                ) {
                    cand.deprioritized = true;
                }
            }
        }
        // Evict purely idle sessions before background-work sessions, longest idle first.
        candidates.sort_by(|a, b| {
            a.deprioritized
                .cmp(&b.deprioritized)
                .then_with(|| b.idle_ms.cmp(&a.idle_ms))
        });

        let mut evicted = Vec::new();
        for cand in candidates {
            if !verdict.evict || evicted.len() >= cfg.max_evictions_per_call {
                break;
            }
            if self
                .evict_idle_slot(
                    &WorkspaceId(cand.workspace_id),
                    &cand.session_id,
                    &cfg,
                    GcPurpose::MemoryPressure,
                )
                .await
            {
                evicted.push(cand.session_id);
                snapshot = probe.sample();
                verdict = evaluate_memory_pressure(&snapshot, &thresholds);
            }
        }

        for _ in 0..cfg.pressure_recheck_attempts {
            if !verdict.block {
                break;
            }
            if cfg.pressure_recheck_delay_ms > 0 {
                tokio::time::sleep(Duration::from_millis(cfg.pressure_recheck_delay_ms)).await;
            }
            snapshot = probe.sample();
            verdict = evaluate_memory_pressure(&snapshot, &thresholds);
        }

        build_eviction_result(&snapshot, &thresholds, true, verdict, evicted)
    }

    pub(crate) async fn evict_for_memory_pressure_before_spawn(
        &self,
        session_id: &str,
    ) -> Option<String> {
        let res = self.evict_for_memory_pressure(Some(session_id)).await;
        if res.still_under_pressure {
            Some(format_memory_pressure_failure_message(&res))
        } else {
            None
        }
    }
}

fn build_eviction_result(
    snapshot: &MemoryPressureSnapshot,
    thresholds: &MemoryPressureThresholds,
    had_memory_pressure: bool,
    verdict: MemoryPressureVerdict,
    evicted_session_ids: Vec<String>,
) -> MemoryPressureEvictionResult {
    MemoryPressureEvictionResult {
        available_memory_bytes: snapshot.available_memory_bytes,
        threshold_bytes: thresholds.threshold_bytes,
        had_memory_pressure,
        still_under_pressure: verdict.block,
        evicted_session_ids,
        pressure_reason: verdict.reason,
        cgroup: snapshot.cgroup.clone(),
        host_available_bytes: snapshot.host_available_bytes,
        available_commit_bytes: snapshot.available_commit_bytes,
        commit_growth_bytes: snapshot.commit_growth_bytes,
        effective_available_commit_bytes: snapshot.effective_available_commit_bytes,
        commit_refusal_floor_bytes: snapshot
            .effective_available_commit_bytes
            .map(|_| thresholds.commit_refusal_floor_bytes),
    }
}
