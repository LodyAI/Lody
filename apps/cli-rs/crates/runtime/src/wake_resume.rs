use crate::DaemonRuntime;
use crate::tonbo_hold::TonboHoldManager;
use crate::workspace::FleetWorkspaceTable;
use lody_ports::ClockPort;
use parking_lot::RwLock;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

const DEFAULT_WAKE_POLL_INTERVAL_MS: u64 = 5_000;
const DEFAULT_SLEEP_JUMP_THRESHOLD_MS: u64 = 20_000;
const TONBO_RESUME_MARKER: &str = "/run/tonbo/resumed";
const TONBO_RESUME_NOTIFY_FILE: &str = "tonbo-resume.notify";

pub(crate) type WakeCallback = Arc<dyn Fn() + Send + Sync>;

/// Detects OS sleep/wake transitions by comparing elapsed wall-clock time between
/// periodic ticks against the expected tick interval.
#[derive(Debug, Clone)]
pub(crate) struct SleepWakeDetector {
    last_epoch_ms: Option<u64>,
    jump_threshold_ms: u64,
}

impl SleepWakeDetector {
    pub(crate) fn new(jump_threshold_ms: u64) -> Self {
        Self {
            last_epoch_ms: None,
            jump_threshold_ms,
        }
    }

    /// Observes the current epoch timestamp and returns `true` when wall-clock time
    /// jumped forward by at least `jump_threshold_ms` (indicating sleep/suspend).
    pub(crate) fn observe(&mut self, now_epoch_ms: u64) -> bool {
        let Some(prev) = self.last_epoch_ms else {
            self.last_epoch_ms = Some(now_epoch_ms);
            return false;
        };
        self.last_epoch_ms = Some(now_epoch_ms);
        now_epoch_ms >= prev && now_epoch_ms.saturating_sub(prev) >= self.jump_threshold_ms
    }
}

/// Tracks Tonbo guest resume generations from `/run/tonbo/resumed`, matching TS
/// `apps/cli/src/lib/tonbo-resume.ts`: a generation already present at startup is
/// treated as historical, and each strictly newer `wake_gen` fires once.
#[derive(Debug, Clone)]
pub(crate) struct TonboResumeTracker {
    marker_path: PathBuf,
    handled_gen: Option<u64>,
}

impl TonboResumeTracker {
    pub(crate) fn new(marker_path: PathBuf) -> Self {
        let initial = read_tonbo_wake_generation(&marker_path);
        Self {
            marker_path,
            handled_gen: initial,
        }
    }

    pub(crate) fn poll(&mut self) -> bool {
        let Some(gen_val) = read_tonbo_wake_generation(&self.marker_path) else {
            return false;
        };
        let is_new = match self.handled_gen {
            None => true,
            Some(prev) => gen_val > prev,
        };
        if is_new {
            self.handled_gen = Some(gen_val);
            true
        } else {
            false
        }
    }
}

pub(crate) fn read_tonbo_wake_generation(marker_path: &Path) -> Option<u64> {
    let raw = std::fs::read_to_string(marker_path).ok()?;
    let val: serde_json::Value = serde_json::from_str(&raw).ok()?;
    val.get("wake_gen").and_then(serde_json::Value::as_u64)
}

fn tonbo_notify_path(data_dir: &Path) -> PathBuf {
    data_dir.join(TONBO_RESUME_NOTIFY_FILE)
}

fn trigger_wake_reconnect(
    workspaces: &Arc<RwLock<FleetWorkspaceTable>>,
    tonbo_hold: &Arc<TonboHoldManager>,
    wake_callbacks: &Arc<RwLock<Vec<WakeCallback>>>,
) {
    lody_telemetry::tracing::info!("system wake/resume detected; triggering immediate reconnect");
    let wakes = workspaces.read().request_all_remote_reconnects();
    for wake in wakes {
        wake.notify_one();
    }
    tonbo_hold.mark_activity("system-wake");
    let callbacks = wake_callbacks.read().clone();
    for cb in callbacks {
        cb();
    }
}

impl DaemonRuntime {
    /// Registers a callback invoked whenever the host wakes from sleep or a Tonbo guest
    /// resumes (e.g. to trigger immediate cloud/Streams WS reconnect).
    pub fn register_wake_callback(&self, cb: WakeCallback) {
        self.wake_callbacks.write().push(cb);
    }

    /// Handles a host wake / guest resume event immediately: clears remote-sync backoff
    /// and wakes all mounted workspace supervisors, refreshes the Tonbo activity hold,
    /// and invokes any registered reconnect callbacks.
    pub fn handle_system_wake(&self) {
        trigger_wake_reconnect(&self.workspaces, &self.tonbo_hold, &self.wake_callbacks);
    }

    /// Starts the cooperative background wake-from-sleep and Tonbo resume monitor if a
    /// Tokio runtime is available. Safe to call repeatedly; starts at most once.
    pub(crate) fn maybe_start_wake_resume_monitor(&self) {
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            self.start_wake_resume_monitor(&handle);
        } else if let Some(rt) = &self.owned_tokio {
            self.start_wake_resume_monitor(rt.handle());
        }
    }

    /// Starts the cooperative background wake-from-sleep and Tonbo resume monitor.
    /// Cancelled cleanly when `self.root_cancel` fires.
    pub fn start_wake_resume_monitor(&self, handle: &tokio::runtime::Handle) {
        if self.root_cancel.is_cancelled() {
            return;
        }
        if self
            .wake_monitor_started
            .swap(true, std::sync::atomic::Ordering::SeqCst)
        {
            return;
        }
        let workspaces = Arc::clone(&self.workspaces);
        let tonbo_hold = Arc::clone(&self.tonbo_hold);
        let wake_callbacks = Arc::clone(&self.wake_callbacks);
        let cancel = self.root_cancel.clone();
        let clock: Arc<dyn ClockPort> = Arc::clone(&self.deps.clock);
        let watch_tonbo = cfg!(target_os = "linux") && lody_env::is_managed_cloud_host();
        let data_dir = self.project_catalog_data_dir.clone();

        handle.spawn(async move {
            let mut sleep_detector = SleepWakeDetector::new(DEFAULT_SLEEP_JUMP_THRESHOLD_MS);
            let _init = sleep_detector.observe(clock.now_epoch_ms().as_u64());
            let mut tonbo_tracker =
                watch_tonbo.then(|| TonboResumeTracker::new(PathBuf::from(TONBO_RESUME_MARKER)));
            let mut last_notify_mtime = data_dir
                .as_deref()
                .and_then(|dir| std::fs::metadata(tonbo_notify_path(dir)).ok())
                .and_then(|m| m.modified().ok());

            let mut interval =
                tokio::time::interval(Duration::from_millis(DEFAULT_WAKE_POLL_INTERVAL_MS));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            interval.tick().await;

            loop {
                tokio::select! {
                    _ = cancel.cancelled() => break,
                    _ = interval.tick() => {
                        let mut woke = sleep_detector.observe(clock.now_epoch_ms().as_u64());
                        if let Some(tracker) = tonbo_tracker.as_mut() {
                            let cur_mtime = data_dir
                                .as_deref()
                                .and_then(|dir| std::fs::metadata(tonbo_notify_path(dir)).ok())
                                .and_then(|m| m.modified().ok());
                            if cur_mtime != last_notify_mtime {
                                last_notify_mtime = cur_mtime;
                            }
                            if tracker.poll() {
                                woke = true;
                            }
                        }
                        if woke {
                            trigger_wake_reconnect(&workspaces, &tonbo_hold, &wake_callbacks);
                        }
                    }
                }
            }
        });
    }
}
