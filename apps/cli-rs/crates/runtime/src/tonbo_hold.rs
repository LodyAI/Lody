use lody_env::{
    DEFAULT_TONBO_HOLD_REQUEST_TIMEOUT_MS, DEFAULT_TONBO_HOLD_TTL_SECONDS, TonboHoldEnv,
    clamp_tonbo_hold_ttl_seconds, resolve_tonbo_hold_renew_interval_ms,
};
use lody_ports::ClockPort;
use parking_lot::Mutex;
use std::collections::HashSet;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;
#[cfg(any(unix, test))]
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::watch;

pub const TONBO_HOLD_PATH: &str = "/holds/lody-active";

pub type SleepFuture = Pin<Box<dyn Future<Output = ()> + Send>>;

/// Abstraction over async sleep timers so tests can drive hold renewals and
/// idle expiry deterministically without wall-clock sleeps.
pub trait TonboHoldSleep: Send + Sync {
    fn sleep_ms(&self, duration_ms: u64) -> SleepFuture;
}

struct TokioTonboHoldSleep;

impl TonboHoldSleep for TokioTonboHoldSleep {
    fn sleep_ms(&self, duration_ms: u64) -> SleepFuture {
        Box::pin(tokio::time::sleep(Duration::from_millis(duration_ms)))
    }
}

#[cfg(unix)]
fn is_unix_socket_present(path: &Path) -> bool {
    use std::os::unix::fs::FileTypeExt;
    std::fs::metadata(path)
        .map(|meta| meta.file_type().is_socket())
        .unwrap_or(false)
}

#[cfg(not(unix))]
fn is_unix_socket_present(_path: &Path) -> bool {
    false
}

fn normalize_hold_path(raw: Option<String>) -> String {
    match raw.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        Some(path) if path.starts_with('/') => path,
        Some(path) => format!("/holds/{path}"),
        None => TONBO_HOLD_PATH.to_string(),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HoldState {
    Idle,
    HoldingActive,
    HoldingIdleWindow { expires_at_ms: u64 },
    Stopped,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RemoteHoldState {
    Absent,
    Present,
    Unknown,
}

fn wants_hold(state: HoldState) -> bool {
    matches!(
        state,
        HoldState::HoldingActive | HoldState::HoldingIdleWindow { .. }
    )
}

pub struct TonboHoldOptions {
    pub socket_path: Option<PathBuf>,
    pub hold_path: Option<String>,
    pub ttl_seconds: Option<u64>,
    pub idle_window_ms: Option<u64>,
    pub renew_interval_ms: Option<u64>,
    pub request_timeout_ms: Option<u64>,
    pub enabled: Option<bool>,
    pub clock: Arc<dyn ClockPort>,
    pub runtime_handle: Option<tokio::runtime::Handle>,
    pub sleep_driver: Option<Arc<dyn TonboHoldSleep>>,
}

struct ManagerState {
    active_work_ids: HashSet<String>,
    hold_state: HoldState,
    remote_hold: RemoteHoldState,
    next_renew_at_ms: Option<u64>,
    reconcile_needed: bool,
    force_renew: bool,
    in_flight_http: bool,
    has_logged_socket_error: bool,
    target_epoch: u64,
}

enum WorkerAction {
    Http {
        is_put: bool,
    },
    ExitStopped(u64),
    Wait {
        epoch: u64,
        next_deadline_ms: Option<u64>,
    },
}

struct SharedInner {
    socket_path: PathBuf,
    hold_path: String,
    ttl_seconds: u64,
    idle_window_ms: u64,
    renew_interval_ms: u64,
    request_timeout_ms: u64,
    is_enabled: bool,
    clock: Arc<dyn ClockPort>,
    sleep_driver: Arc<dyn TonboHoldSleep>,
    runtime_handle: Option<tokio::runtime::Handle>,
    state: Mutex<ManagerState>,
    wake_tx: watch::Sender<u64>,
    quiescent_tx: watch::Sender<u64>,
    wait_gen_tx: watch::Sender<u64>,
    stop_done_tx: watch::Sender<bool>,
    worker_started: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

/// RAII guard that keeps a Tonbo wake-hold work item active until dropped.
pub struct TonboWorkGuard {
    hold: Arc<TonboHoldManager>,
    id: String,
    released: bool,
}

impl TonboWorkGuard {
    /// Releases this work item early before the guard is dropped.
    pub fn release(mut self) {
        if !self.released {
            self.released = true;
            self.hold.end_work(&self.id);
        }
    }
}

impl Drop for TonboWorkGuard {
    fn drop(&mut self) {
        if !self.released {
            self.released = true;
            self.hold.end_work(&self.id);
        }
    }
}

/// Keeps a Tonbo guest wake-hold (`/holds/lody-active`) alive while agent turns,
/// background managed runs, or recent RPC activity are ongoing, and releases it
/// once the machine becomes idle or shuts down so Tonbo can suspend compute cleanly.
pub struct TonboHoldManager {
    inner: Arc<SharedInner>,
}

impl TonboHoldManager {
    /// Returns an inert disabled hold manager for non-Tonbo or unit-test defaults.
    pub fn noop(clock: Arc<dyn ClockPort>) -> Self {
        Self::new(TonboHoldOptions {
            socket_path: None,
            hold_path: None,
            ttl_seconds: None,
            idle_window_ms: None,
            renew_interval_ms: None,
            request_timeout_ms: None,
            enabled: Some(false),
            clock,
            runtime_handle: None,
            sleep_driver: None,
        })
    }

    pub fn from_env(
        clock: Arc<dyn ClockPort>,
        runtime_handle: Option<tokio::runtime::Handle>,
    ) -> Self {
        let env = TonboHoldEnv::from_process();
        Self::new(TonboHoldOptions {
            socket_path: Some(env.socket_path),
            hold_path: None,
            ttl_seconds: Some(env.ttl_seconds),
            idle_window_ms: Some(env.idle_window_ms),
            renew_interval_ms: None,
            request_timeout_ms: None,
            enabled: None,
            clock,
            runtime_handle,
            sleep_driver: None,
        })
    }

    pub fn new(options: TonboHoldOptions) -> Self {
        let env = TonboHoldEnv::default();
        let socket_path = options.socket_path.unwrap_or(env.socket_path);
        let hold_path = normalize_hold_path(options.hold_path);
        let ttl_seconds = options
            .ttl_seconds
            .map(|v| clamp_tonbo_hold_ttl_seconds(v as f64))
            .unwrap_or(DEFAULT_TONBO_HOLD_TTL_SECONDS);
        let idle_window_ms = options.idle_window_ms.unwrap_or(env.idle_window_ms);
        let renew_interval_ms = options
            .renew_interval_ms
            .unwrap_or_else(|| resolve_tonbo_hold_renew_interval_ms(ttl_seconds))
            .max(1);
        let request_timeout_ms = options
            .request_timeout_ms
            .unwrap_or(DEFAULT_TONBO_HOLD_REQUEST_TIMEOUT_MS)
            .max(100);
        let is_enabled = options
            .enabled
            .unwrap_or_else(|| is_unix_socket_present(&socket_path));
        let sleep_driver = options
            .sleep_driver
            .unwrap_or_else(|| Arc::new(TokioTonboHoldSleep));
        let (wake_tx, _) = watch::channel(0u64);
        let (quiescent_tx, _) = watch::channel(0u64);
        let (wait_gen_tx, _) = watch::channel(0u64);
        let (stop_done_tx, _) = watch::channel(false);

        Self {
            inner: Arc::new(SharedInner {
                socket_path,
                hold_path,
                ttl_seconds,
                idle_window_ms,
                renew_interval_ms,
                request_timeout_ms,
                is_enabled,
                clock: options.clock,
                sleep_driver,
                runtime_handle: options.runtime_handle,
                state: Mutex::new(ManagerState {
                    active_work_ids: HashSet::new(),
                    hold_state: HoldState::Idle,
                    remote_hold: RemoteHoldState::Absent,
                    next_renew_at_ms: None,
                    reconcile_needed: false,
                    force_renew: false,
                    in_flight_http: false,
                    has_logged_socket_error: false,
                    target_epoch: 0,
                }),
                wake_tx,
                quiescent_tx,
                wait_gen_tx,
                stop_done_tx,
                worker_started: Mutex::new(None),
            }),
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.inner.is_enabled
    }

    pub fn socket_path(&self) -> &Path {
        &self.inner.socket_path
    }

    pub fn hold_path(&self) -> &str {
        &self.inner.hold_path
    }

    pub fn ttl_seconds(&self) -> u64 {
        self.inner.ttl_seconds
    }

    pub fn idle_window_ms(&self) -> u64 {
        self.inner.idle_window_ms
    }

    pub fn renew_interval_ms(&self) -> u64 {
        self.inner.renew_interval_ms
    }

    pub fn mark_activity(&self, _reason: &str) {
        if !self.inner.is_enabled {
            return;
        }
        self.inner.ensure_worker_started();
        let should_wake = {
            let mut guard = self.inner.state.lock();
            if guard.hold_state == HoldState::Stopped {
                return;
            }
            let now = self.inner.clock.now_monotonic_ms().as_u64();
            if !guard.active_work_ids.is_empty() {
                guard.hold_state = HoldState::HoldingActive;
                if guard.next_renew_at_ms.is_none() {
                    guard.next_renew_at_ms = Some(now.saturating_add(self.inner.renew_interval_ms));
                }
                if guard.remote_hold != RemoteHoldState::Present {
                    guard.reconcile_needed = true;
                }
                guard.target_epoch = guard.target_epoch.wrapping_add(1);
                true
            } else if self.inner.idle_window_ms == 0 {
                false
            } else {
                guard.hold_state = HoldState::HoldingIdleWindow {
                    expires_at_ms: now.saturating_add(self.inner.idle_window_ms),
                };
                if guard.next_renew_at_ms.is_none() {
                    guard.next_renew_at_ms = Some(now.saturating_add(self.inner.renew_interval_ms));
                }
                if guard.remote_hold != RemoteHoldState::Present {
                    guard.reconcile_needed = true;
                }
                guard.target_epoch = guard.target_epoch.wrapping_add(1);
                true
            }
        };
        if should_wake {
            self.inner.wake_tx.send_modify(|s| *s = s.wrapping_add(1));
        }
    }

    pub fn begin_work(&self, id: impl Into<String>) {
        if !self.inner.is_enabled {
            return;
        }
        self.inner.ensure_worker_started();
        {
            let mut guard = self.inner.state.lock();
            if guard.hold_state == HoldState::Stopped {
                return;
            }
            let now = self.inner.clock.now_monotonic_ms().as_u64();
            guard.active_work_ids.insert(id.into());
            guard.hold_state = HoldState::HoldingActive;
            if guard.next_renew_at_ms.is_none() {
                guard.next_renew_at_ms = Some(now.saturating_add(self.inner.renew_interval_ms));
            }
            if guard.remote_hold != RemoteHoldState::Present {
                guard.reconcile_needed = true;
            }
            guard.target_epoch = guard.target_epoch.wrapping_add(1);
        }
        self.inner.wake_tx.send_modify(|s| *s = s.wrapping_add(1));
    }

    pub fn end_work(&self, id: &str) {
        if !self.inner.is_enabled {
            return;
        }
        {
            let mut guard = self.inner.state.lock();
            if guard.hold_state == HoldState::Stopped {
                return;
            }
            if !guard.active_work_ids.remove(id) {
                return;
            }
            if !guard.active_work_ids.is_empty() {
                return;
            }
            let now = self.inner.clock.now_monotonic_ms().as_u64();
            if self.inner.idle_window_ms == 0 {
                guard.hold_state = HoldState::Idle;
                guard.next_renew_at_ms = None;
                guard.reconcile_needed = true;
            } else {
                guard.hold_state = HoldState::HoldingIdleWindow {
                    expires_at_ms: now.saturating_add(self.inner.idle_window_ms),
                };
                if guard.next_renew_at_ms.is_none() {
                    guard.next_renew_at_ms = Some(now.saturating_add(self.inner.renew_interval_ms));
                }
                if guard.remote_hold != RemoteHoldState::Present {
                    guard.reconcile_needed = true;
                }
            }
            guard.target_epoch = guard.target_epoch.wrapping_add(1);
        }
        self.inner.wake_tx.send_modify(|s| *s = s.wrapping_add(1));
    }

    pub fn enter_work(self: &Arc<Self>, id: impl Into<String>) -> TonboWorkGuard {
        let id = id.into();
        self.begin_work(id.clone());
        TonboWorkGuard {
            hold: Arc::clone(self),
            id,
            released: false,
        }
    }

    pub async fn with_work<F, T>(self: &Arc<Self>, id: impl Into<String>, fut: F) -> T
    where
        F: Future<Output = T>,
    {
        let _guard = self.enter_work(id);
        fut.await
    }

    /// Waits for any queued hold HTTP calls and timer reconciliations to settle; primarily for tests.
    pub async fn flush(&self) {
        if !self.inner.is_enabled {
            return;
        }
        if self.inner.worker_started.lock().is_none() {
            return;
        }
        let mut rx = self.inner.quiescent_tx.subscribe();
        loop {
            let target = self.inner.state.lock().target_epoch;
            if *rx.borrow_and_update() >= target {
                return;
            }
            if rx.changed().await.is_err() {
                return;
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn wait_gen(&self) -> u64 {
        *self.inner.wait_gen_tx.borrow()
    }

    #[cfg(test)]
    pub(crate) fn is_quiescent(&self) -> bool {
        if !self.inner.is_enabled || self.inner.worker_started.lock().is_none() {
            return true;
        }
        let target = self.inner.state.lock().target_epoch;
        *self.inner.quiescent_tx.borrow() >= target
    }

    #[cfg(test)]
    pub(crate) async fn wait_for_idle_window(&self) {
        let mut settled = self.inner.quiescent_tx.subscribe();
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let epoch = *settled.borrow_and_update();
                {
                    let state = self.inner.state.lock();
                    if epoch == state.target_epoch
                        && matches!(state.hold_state, HoldState::HoldingIdleWindow { .. })
                    {
                        return;
                    }
                }
                settled.changed().await.expect("hold worker stopped");
            }
        })
        .await
        .unwrap_or_else(|_| {
            panic!(
                "work did not release into the idle window; snap={}",
                self.debug_snapshot()
            )
        });
    }

    #[cfg(test)]
    pub(crate) fn debug_snapshot(&self) -> String {
        let now_ms = self.inner.clock.now_monotonic_ms().as_u64();
        let guard = self.inner.state.lock();
        let mut active: Vec<&String> = guard.active_work_ids.iter().collect();
        active.sort();
        let quiescent = *self.inner.quiescent_tx.borrow();
        let wait_gen = *self.inner.wait_gen_tx.borrow();
        format!(
            "now_ms={now_ms} hold_state={:?} remote_hold={:?} active_work_ids={active:?} next_renew_at_ms={:?} reconcile_needed={} force_renew={} in_flight_http={} target_epoch={} quiescent={quiescent} wait_gen={wait_gen}",
            guard.hold_state,
            guard.remote_hold,
            guard.next_renew_at_ms,
            guard.reconcile_needed,
            guard.force_renew,
            guard.in_flight_http,
            guard.target_epoch,
        )
    }

    #[cfg(test)]
    pub(crate) async fn wait_until_next_wait(&self, prev_gen: u64) {
        if !self.inner.is_enabled || self.inner.worker_started.lock().is_none() {
            return;
        }
        let mut rx = self.inner.wait_gen_tx.subscribe();
        loop {
            if *rx.borrow_and_update() > prev_gen || *self.inner.stop_done_tx.borrow() {
                return;
            }
            if rx.changed().await.is_err() {
                return;
            }
        }
    }

    pub async fn stop(&self) {
        if !self.inner.is_enabled {
            return;
        }
        let has_worker = self.inner.worker_started.lock().is_some();
        let needs_stop_delete = {
            let mut guard = self.inner.state.lock();
            guard.active_work_ids.clear();
            guard.hold_state = HoldState::Stopped;
            guard.next_renew_at_ms = None;
            let needs_delete = guard.remote_hold != RemoteHoldState::Absent;
            if needs_delete {
                guard.reconcile_needed = true;
            }
            guard.target_epoch = guard.target_epoch.wrapping_add(1);
            needs_delete
        };

        if !has_worker && !needs_stop_delete {
            self.inner.stop_done_tx.send_replace(true);
            return;
        }
        self.inner.ensure_worker_started();
        self.inner.wake_tx.send_modify(|s| *s = s.wrapping_add(1));

        let mut done_rx = self.inner.stop_done_tx.subscribe();
        while !*done_rx.borrow_and_update() {
            if done_rx.changed().await.is_err() {
                break;
            }
        }
    }

    pub async fn stop_bounded(&self, budget: Duration) {
        if !self.inner.is_enabled {
            return;
        }
        let effective_budget =
            budget.max(Duration::from_millis(self.inner.request_timeout_ms + 200));
        if tokio::time::timeout(effective_budget, self.stop())
            .await
            .is_err()
        {
            lody_telemetry::tracing::warn!(
                budget_ms = effective_budget.as_millis() as u64,
                "tonbo-hold stop timed out during shutdown"
            );
        }
    }
}

impl Drop for SharedInner {
    fn drop(&mut self) {
        if let Some(handle) = self.worker_started.get_mut().take() {
            handle.abort();
        }
    }
}

impl SharedInner {
    fn ensure_worker_started(self: &Arc<Self>) {
        if !self.is_enabled {
            return;
        }
        let mut worker = self.worker_started.lock();
        if worker.is_some() {
            return;
        }
        let Some(handle) = self
            .runtime_handle
            .clone()
            .or_else(|| tokio::runtime::Handle::try_current().ok())
        else {
            lody_telemetry::tracing::debug!(
                "tonbo-hold skipped worker spawn because no tokio runtime is active"
            );
            return;
        };
        let inner = Arc::clone(self);
        *worker = Some(handle.spawn(async move {
            inner.run_worker().await;
        }));
    }

    async fn run_worker(self: Arc<Self>) {
        let mut wake_rx = self.wake_tx.subscribe();
        loop {
            let _seen = *wake_rx.borrow_and_update();
            let now = self.clock.now_monotonic_ms().as_u64();
            let action = {
                let mut guard = self.state.lock();
                if let HoldState::HoldingIdleWindow { expires_at_ms } = guard.hold_state
                    && now >= expires_at_ms
                {
                    guard.hold_state = HoldState::Idle;
                    guard.next_renew_at_ms = None;
                    guard.reconcile_needed = true;
                }

                if wants_hold(guard.hold_state)
                    && let Some(renew_at) = guard.next_renew_at_ms
                    && now >= renew_at
                {
                    let mut next = renew_at.saturating_add(self.renew_interval_ms);
                    if next <= now {
                        next = now.saturating_add(self.renew_interval_ms);
                    }
                    guard.next_renew_at_ms = Some(next);
                    guard.force_renew = true;
                    guard.reconcile_needed = true;
                }

                let is_stopped = guard.hold_state == HoldState::Stopped;
                let wants = wants_hold(guard.hold_state);
                let do_put = !is_stopped
                    && guard.reconcile_needed
                    && wants
                    && (guard.remote_hold != RemoteHoldState::Present || guard.force_renew);
                let do_delete = guard.reconcile_needed
                    && !wants
                    && guard.remote_hold != RemoteHoldState::Absent;

                if do_put || do_delete {
                    guard.reconcile_needed = false;
                    guard.force_renew = false;
                    guard.in_flight_http = true;
                    if (do_put && guard.remote_hold == RemoteHoldState::Absent)
                        || (do_delete && guard.remote_hold == RemoteHoldState::Present)
                    {
                        guard.remote_hold = RemoteHoldState::Unknown;
                    }
                    WorkerAction::Http { is_put: do_put }
                } else if is_stopped {
                    guard.reconcile_needed = false;
                    guard.remote_hold = RemoteHoldState::Absent;
                    WorkerAction::ExitStopped(guard.target_epoch)
                } else {
                    guard.reconcile_needed = false;
                    guard.force_renew = false;
                    let next_deadline_ms = match (guard.hold_state, guard.next_renew_at_ms) {
                        (HoldState::HoldingIdleWindow { expires_at_ms }, Some(r)) => {
                            Some(expires_at_ms.min(r))
                        }
                        (HoldState::HoldingIdleWindow { expires_at_ms }, None) => {
                            Some(expires_at_ms)
                        }
                        (HoldState::HoldingActive, r) => r,
                        (HoldState::Idle | HoldState::Stopped, _) => None,
                    };
                    WorkerAction::Wait {
                        epoch: guard.target_epoch,
                        next_deadline_ms,
                    }
                }
            };

            match action {
                WorkerAction::Http { is_put } => {
                    let (method, body) = if is_put {
                        ("PUT", Some(format!("{{\"seconds\":{}}}", self.ttl_seconds)))
                    } else {
                        ("DELETE", None)
                    };
                    let result = self.request_socket(method, body.as_deref()).await;
                    {
                        let mut guard = self.state.lock();
                        guard.in_flight_http = false;
                        match result {
                            Ok(status) => {
                                guard.has_logged_socket_error = false;
                                guard.remote_hold = if is_put {
                                    RemoteHoldState::Present
                                } else {
                                    RemoteHoldState::Absent
                                };
                                lody_telemetry::tracing::debug!(
                                    method,
                                    path = %self.hold_path,
                                    status,
                                    "tonbo-hold request succeeded"
                                );
                            }
                            Err(detail) => {
                                if is_put {
                                    guard.remote_hold = RemoteHoldState::Unknown;
                                }
                                if !guard.has_logged_socket_error {
                                    guard.has_logged_socket_error = true;
                                    lody_telemetry::tracing::warn!(
                                        method,
                                        path = %self.hold_path,
                                        socket = %self.socket_path.display(),
                                        detail = %detail,
                                        "tonbo-hold request failed"
                                    );
                                } else {
                                    lody_telemetry::tracing::debug!(
                                        method,
                                        path = %self.hold_path,
                                        socket = %self.socket_path.display(),
                                        detail = %detail,
                                        "tonbo-hold request failed"
                                    );
                                }
                            }
                        }

                        if guard.hold_state == HoldState::Stopped {
                            if is_put {
                                guard.reconcile_needed = true;
                            } else {
                                guard.remote_hold = RemoteHoldState::Absent;
                            }
                        } else {
                            let cur_wants = wants_hold(guard.hold_state);
                            if is_put {
                                if !cur_wants && guard.remote_hold != RemoteHoldState::Absent {
                                    guard.reconcile_needed = true;
                                }
                            } else if cur_wants && guard.remote_hold != RemoteHoldState::Present {
                                guard.reconcile_needed = true;
                            }
                        }
                    }
                }
                WorkerAction::ExitStopped(epoch) => {
                    self.quiescent_tx.send_if_modified(|q| {
                        if *q < epoch {
                            *q = epoch;
                            true
                        } else {
                            false
                        }
                    });
                    self.stop_done_tx.send_replace(true);
                    break;
                }
                WorkerAction::Wait {
                    epoch,
                    next_deadline_ms,
                } => {
                    let sleep_fut = next_deadline_ms.map(|dl| {
                        let remaining = dl.saturating_sub(now);
                        self.sleep_driver.sleep_ms(remaining)
                    });
                    if !wake_rx.has_changed().unwrap_or(false) {
                        // Publish wait_gen before quiescent so flush() guarantees the
                        // worker has already incremented wait_gen for this wait cycle;
                        // otherwise advance_by() can read a stale prev_gen and unblock
                        // early before this iteration's timer fires.
                        self.wait_gen_tx.send_modify(|g| *g = g.wrapping_add(1));
                        self.quiescent_tx.send_if_modified(|q| {
                            if *q < epoch {
                                *q = epoch;
                                true
                            } else {
                                false
                            }
                        });
                    }
                    match sleep_fut {
                        Some(sleep) => {
                            tokio::select! {
                                biased;
                                changed = wake_rx.changed() => {
                                    if changed.is_err() {
                                        break;
                                    }
                                }
                                () = sleep => {}
                            }
                        }
                        None => {
                            if wake_rx.changed().await.is_err() {
                                break;
                            }
                        }
                    }
                }
            }
        }
    }

    async fn request_socket(&self, method: &str, body: Option<&str>) -> Result<u16, String> {
        let timeout_fut = self.sleep_driver.sleep_ms(self.request_timeout_ms);
        let io_fut = send_unix_http_request(&self.socket_path, &self.hold_path, method, body);
        tokio::select! {
            biased;
            res = io_fut => res,
            () = timeout_fut => Err(format!("Timed out after {}ms", self.request_timeout_ms)),
        }
    }
}

#[cfg(unix)]
async fn send_unix_http_request(
    socket_path: &Path,
    hold_path: &str,
    method: &str,
    body: Option<&str>,
) -> Result<u16, String> {
    let mut stream = tokio::net::UnixStream::connect(socket_path)
        .await
        .map_err(|err| format!("connect: {err}"))?;

    let mut req = format!("{method} {hold_path} HTTP/1.1\r\nHost: tonbo\r\nConnection: close\r\n");
    if let Some(payload) = body {
        req.push_str(&format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            payload.len()
        ));
    }
    req.push_str("\r\n");
    if let Some(payload) = body {
        req.push_str(payload);
    }

    stream
        .write_all(req.as_bytes())
        .await
        .map_err(|err| format!("write: {err}"))?;
    stream
        .flush()
        .await
        .map_err(|err| format!("flush: {err}"))?;

    let mut buf = Vec::with_capacity(512);
    let mut chunk = [0u8; 512];
    loop {
        let n = stream
            .read(&mut chunk)
            .await
            .map_err(|err| format!("read: {err}"))?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
        if buf.windows(4).any(|w| w == b"\r\n\r\n") || buf.len() >= 16_384 {
            break;
        }
    }

    let text = String::from_utf8_lossy(&buf);
    let status_line = text
        .lines()
        .next()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .ok_or_else(|| "empty HTTP response".to_string())?;
    let status_code = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| format!("malformed HTTP status line: {status_line}"))?;

    if (200..300).contains(&status_code) {
        Ok(status_code)
    } else {
        Err(format!("HTTP {status_code}"))
    }
}

#[cfg(not(unix))]
async fn send_unix_http_request(
    _socket_path: &Path,
    _hold_path: &str,
    _method: &str,
    _body: Option<&str>,
) -> Result<u16, String> {
    Err("unix sockets unavailable on this platform".to_string())
}

#[cfg(test)]
#[path = "tonbo_hold_runtime_tests.rs"]
mod runtime_tests;

#[cfg(test)]
#[expect(clippy::disallowed_methods, reason = "test helper task")]
pub(crate) mod test_support {
    use super::*;
    use lody_ports::{EpochMs, MonotonicMs};
    use std::sync::atomic::{AtomicU64, Ordering};
    use tokio::sync::oneshot;

    struct ScheduledTimer {
        id: u64,
        wake_at_ms: u64,
        tx: Option<oneshot::Sender<()>>,
    }

    pub(crate) struct FakeClockAndTimers {
        now_ms: AtomicU64,
        next_id: AtomicU64,
        waiters: Arc<Mutex<Vec<ScheduledTimer>>>,
    }

    impl FakeClockAndTimers {
        pub(crate) fn new(initial_ms: u64) -> Arc<Self> {
            Arc::new(Self {
                now_ms: AtomicU64::new(initial_ms),
                next_id: AtomicU64::new(1),
                waiters: Arc::new(Mutex::new(Vec::new())),
            })
        }

        pub(crate) fn now(&self) -> u64 {
            self.now_ms.load(Ordering::SeqCst)
        }

        pub(crate) fn pending_count(&self) -> usize {
            let mut guard = self.waiters.lock();
            guard.retain(|w| w.tx.as_ref().is_some_and(|tx| !tx.is_closed()));
            guard.len()
        }

        pub(crate) async fn advance_by(&self, manager: &TonboHoldManager, ms: u64) {
            manager.flush().await;
            let target_ms = self.now().saturating_add(ms);
            loop {
                let next = {
                    let mut guard = self.waiters.lock();
                    guard.retain(|w| w.tx.as_ref().is_some_and(|tx| !tx.is_closed()));
                    let earliest_idx = guard
                        .iter()
                        .enumerate()
                        .filter(|(_, w)| w.wake_at_ms <= target_ms)
                        .min_by_key(|(_, w)| w.wake_at_ms)
                        .map(|(idx, _)| idx);
                    earliest_idx.map(|idx| guard.remove(idx))
                };
                let Some(mut waiter) = next else {
                    if !manager.is_quiescent() {
                        manager.flush().await;
                        continue;
                    }
                    self.now_ms.store(target_ms, Ordering::SeqCst);
                    return;
                };
                self.now_ms.store(waiter.wake_at_ms, Ordering::SeqCst);
                let prev_gen = manager.wait_gen();
                if let Some(tx) = waiter.tx.take() {
                    let _sent = tx.send(());
                }
                manager.wait_until_next_wait(prev_gen).await;
                manager.flush().await;
            }
        }
    }

    impl ClockPort for FakeClockAndTimers {
        fn now_epoch_ms(&self) -> EpochMs {
            EpochMs(self.now())
        }

        fn now_monotonic_ms(&self) -> MonotonicMs {
            MonotonicMs(self.now())
        }

        fn now_iso_utc(&self) -> String {
            format!("epoch-ms:{}", self.now())
        }
    }

    struct FakeSleepFuture {
        id: u64,
        rx: oneshot::Receiver<()>,
        waiters: Arc<Mutex<Vec<ScheduledTimer>>>,
    }

    impl Future for FakeSleepFuture {
        type Output = ();

        fn poll(
            mut self: Pin<&mut Self>,
            cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Self::Output> {
            match Pin::new(&mut self.rx).poll(cx) {
                std::task::Poll::Ready(_) => std::task::Poll::Ready(()),
                std::task::Poll::Pending => std::task::Poll::Pending,
            }
        }
    }

    impl Drop for FakeSleepFuture {
        fn drop(&mut self) {
            self.waiters.lock().retain(|w| w.id != self.id);
        }
    }

    impl TonboHoldSleep for FakeClockAndTimers {
        fn sleep_ms(&self, duration_ms: u64) -> SleepFuture {
            let id = self.next_id.fetch_add(1, Ordering::SeqCst);
            let wake_at_ms = self.now().saturating_add(duration_ms);
            let (tx, rx) = oneshot::channel();
            self.waiters.lock().push(ScheduledTimer {
                id,
                wake_at_ms,
                tx: Some(tx),
            });
            Box::pin(FakeSleepFuture {
                id,
                rx,
                waiters: Arc::clone(&self.waiters),
            })
        }
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub(crate) struct RecordedHoldRequest {
        pub method: String,
        pub path: String,
        pub host: Option<String>,
        pub body: String,
    }

    pub(crate) struct FakeUnixHoldServer {
        pub requests: Arc<Mutex<Vec<RecordedHoldRequest>>>,
        shutdown_tx: watch::Sender<bool>,
        task: Option<tokio::task::JoinHandle<()>>,
    }

    impl FakeUnixHoldServer {
        pub(crate) async fn start<F>(socket_path: &Path, handler: F) -> Self
        where
            F: Fn(
                    RecordedHoldRequest,
                    tokio::net::UnixStream,
                ) -> Pin<Box<dyn Future<Output = ()> + Send>>
                + Send
                + Sync
                + 'static,
        {
            let listener =
                tokio::net::UnixListener::bind(socket_path).expect("bind unix hold sock");
            let requests = Arc::new(Mutex::new(Vec::new()));
            let reqs_clone = Arc::clone(&requests);
            let handler = Arc::new(handler);
            let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
            let task = tokio::spawn(async move {
                loop {
                    tokio::select! {
                        changed = shutdown_rx.changed() => {
                            if changed.is_err() || *shutdown_rx.borrow() {
                                break;
                            }
                        }
                        accept_res = listener.accept() => {
                            let Ok((mut stream, _)) = accept_res else {
                                break;
                            };
                            let reqs_inner = Arc::clone(&reqs_clone);
                            let handler_inner = Arc::clone(&handler);
                            tokio::spawn(async move {
                                let Some(recorded) = read_raw_http_request(&mut stream).await else {
                                    return;
                                };
                                reqs_inner.lock().push(recorded.clone());
                                handler_inner(recorded, stream).await;
                            });
                        }
                    }
                }
            });
            Self {
                requests,
                shutdown_tx,
                task: Some(task),
            }
        }

        pub(crate) async fn start_ok(socket_path: &Path) -> Self {
            Self::start(socket_path, |_req, mut stream| {
                Box::pin(async move {
                    drop(
                        stream
                            .write_all(
                                b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"ok\":true}",
                            )
                            .await,
                    );
                    drop(stream.shutdown().await);
                })
            })
            .await
        }

        pub(crate) fn snapshot(&self) -> Vec<RecordedHoldRequest> {
            self.requests.lock().clone()
        }

        pub(crate) async fn close(mut self) {
            let _sent = self.shutdown_tx.send(true);
            if let Some(task) = self.task.take() {
                drop(task.await);
            }
        }
    }

    impl Drop for FakeUnixHoldServer {
        fn drop(&mut self) {
            let _sent = self.shutdown_tx.send(true);
            if let Some(task) = self.task.take() {
                task.abort();
            }
        }
    }

    async fn read_raw_http_request(
        stream: &mut tokio::net::UnixStream,
    ) -> Option<RecordedHoldRequest> {
        let mut buf = Vec::with_capacity(512);
        let mut chunk = [0u8; 512];
        let header_end = loop {
            let n = stream.read(&mut chunk).await.ok()?;
            if n == 0 {
                return None;
            }
            buf.extend_from_slice(&chunk[..n]);
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
        };
        let header_text = String::from_utf8_lossy(&buf[..header_end]);
        let mut lines = header_text.lines();
        let req_line = lines.next()?;
        let mut parts = req_line.split_whitespace();
        let method = parts.next()?.to_string();
        let path = parts.next()?.to_string();
        let mut host = None;
        let mut content_len = 0usize;
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                if k.trim().eq_ignore_ascii_case("host") {
                    host = Some(v.trim().to_string());
                } else if k.trim().eq_ignore_ascii_case("content-length") {
                    content_len = v.trim().parse::<usize>().unwrap_or(0);
                }
            }
        }
        while buf.len() < header_end + content_len {
            let n = stream.read(&mut chunk).await.ok()?;
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
        }
        let body_end = (header_end + content_len).min(buf.len());
        let body = String::from_utf8_lossy(&buf[header_end..body_end]).to_string();
        Some(RecordedHoldRequest {
            method,
            path,
            host,
            body,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::{FakeClockAndTimers, FakeUnixHoldServer, RecordedHoldRequest};
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    #[tokio::test]
    async fn stays_noop_on_non_tonbo_machines_when_socket_missing_or_regular_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        let missing_socket = dir.path().join("missing.sock");
        let regular_file = dir.path().join("not-a-socket");
        std::fs::write(&regular_file, "plain-file").expect("write file");

        let timers = FakeClockAndTimers::new(1_000_000);
        let missing_manager = TonboHoldManager::new(TonboHoldOptions {
            socket_path: Some(missing_socket),
            hold_path: None,
            ttl_seconds: None,
            idle_window_ms: None,
            renew_interval_ms: None,
            request_timeout_ms: None,
            enabled: None,
            clock: Arc::clone(&timers) as Arc<dyn ClockPort>,
            runtime_handle: Some(tokio::runtime::Handle::current()),
            sleep_driver: Some(Arc::clone(&timers) as Arc<dyn TonboHoldSleep>),
        });
        let non_socket_manager = TonboHoldManager::new(TonboHoldOptions {
            socket_path: Some(regular_file),
            hold_path: None,
            ttl_seconds: None,
            idle_window_ms: None,
            renew_interval_ms: None,
            request_timeout_ms: None,
            enabled: None,
            clock: Arc::clone(&timers) as Arc<dyn ClockPort>,
            runtime_handle: Some(tokio::runtime::Handle::current()),
            sleep_driver: Some(Arc::clone(&timers) as Arc<dyn TonboHoldSleep>),
        });

        assert!(!missing_manager.is_enabled());
        assert!(!non_socket_manager.is_enabled());

        missing_manager.begin_work("turn-1");
        missing_manager.mark_activity("rpc");
        missing_manager.end_work("turn-1");
        missing_manager.flush().await;
        missing_manager.stop().await;
        assert_eq!(timers.pending_count(), 0);
    }

    #[tokio::test]
    async fn acquires_renews_extends_on_activity_and_releases_after_idle_window() {
        let dir = tempfile::tempdir().expect("tempdir");
        let socket_path = dir.path().join("hold.sock");
        let server = FakeUnixHoldServer::start_ok(&socket_path).await;
        let timers = FakeClockAndTimers::new(1_000_000);
        let manager = TonboHoldManager::new(TonboHoldOptions {
            socket_path: Some(socket_path),
            hold_path: None,
            ttl_seconds: None,
            idle_window_ms: None,
            renew_interval_ms: None,
            request_timeout_ms: None,
            enabled: None,
            clock: Arc::clone(&timers) as Arc<dyn ClockPort>,
            runtime_handle: Some(tokio::runtime::Handle::current()),
            sleep_driver: Some(Arc::clone(&timers) as Arc<dyn TonboHoldSleep>),
        });
        assert!(manager.is_enabled());

        manager.mark_activity("incoming-user-turn");
        manager.flush().await;
        assert_eq!(
            server.snapshot(),
            vec![RecordedHoldRequest {
                method: "PUT".to_string(),
                path: "/holds/lody-active".to_string(),
                host: Some("tonbo".to_string()),
                body: "{\"seconds\":600}".to_string(),
            }]
        );

        // Advance 240s: renewals at 60s, 120s, 180s, 240s.
        timers.advance_by(&manager, 240_000).await;
        assert_eq!(server.snapshot().len(), 5);
        assert!(server.snapshot().iter().all(|r| r.method == "PUT"));

        // New activity at t=240s extends idle window to t=840s without duplicate PUT.
        manager.mark_activity("machine-rpc");
        manager.flush().await;
        assert_eq!(server.snapshot().len(), 5);

        // Advance 599s to t=839s: renewals at 300s..780s (9 renewals).
        timers.advance_by(&manager, 599_000).await;
        assert_eq!(server.snapshot().len(), 14);
        assert!(server.snapshot().iter().all(|r| r.method == "PUT"));

        // Advance 1s to t=840s: idle window expires and sends DELETE without spurious PUT.
        timers.advance_by(&manager, 1_000).await;
        let reqs = server.snapshot();
        assert_eq!(reqs.len(), 15);
        assert_eq!(reqs[14].method, "DELETE");
        assert_eq!(reqs[14].path, "/holds/lody-active");
        assert_eq!(reqs[14].host.as_deref(), Some("tonbo"));
        assert_eq!(timers.pending_count(), 0);

        manager.stop().await;
        server.close().await;
    }

    #[tokio::test]
    async fn holds_across_concurrent_work_and_releases_after_post_work_idle_window() {
        let dir = tempfile::tempdir().expect("tempdir");
        let socket_path = dir.path().join("hold.sock");
        let server = FakeUnixHoldServer::start_ok(&socket_path).await;
        let timers = FakeClockAndTimers::new(1_000_000);
        let manager = Arc::new(TonboHoldManager::new(TonboHoldOptions {
            socket_path: Some(socket_path),
            hold_path: None,
            ttl_seconds: Some(420),
            idle_window_ms: Some(180_000),
            renew_interval_ms: None,
            request_timeout_ms: None,
            enabled: None,
            clock: Arc::clone(&timers) as Arc<dyn ClockPort>,
            runtime_handle: Some(tokio::runtime::Handle::current()),
            sleep_driver: Some(Arc::clone(&timers) as Arc<dyn TonboHoldSleep>),
        }));

        manager.begin_work("turn-1");
        let guard = manager.enter_work("managed-run-1");
        // Duplicate begin_work is idempotent.
        manager.begin_work("turn-1");
        manager.flush().await;
        assert_eq!(
            server.snapshot(),
            vec![RecordedHoldRequest {
                method: "PUT".to_string(),
                path: "/holds/lody-active".to_string(),
                host: Some("tonbo".to_string()),
                body: "{\"seconds\":420}".to_string(),
            }]
        );

        // Work runs 7 minutes (> 3m idle window): stays active and renews every 60s.
        timers.advance_by(&manager, 420_000).await;
        assert_eq!(server.snapshot().len(), 8);
        assert!(server.snapshot().iter().all(|r| r.method == "PUT"));

        // Ending one item keeps hold alive while second remains active.
        drop(guard);
        timers.advance_by(&manager, 240_000).await;
        assert!(server.snapshot().iter().all(|r| r.method == "PUT"));

        // Ending last work item starts rolling 180s idle window; duplicate end_work is idempotent.
        manager.end_work("turn-1");
        manager.end_work("turn-1");
        timers.advance_by(&manager, 179_000).await;
        assert!(server.snapshot().iter().all(|r| r.method == "PUT"));

        timers.advance_by(&manager, 1_000).await;
        assert_eq!(
            server.snapshot().last().map(|r| r.method.as_str()),
            Some("DELETE")
        );

        manager.stop().await;
        server.close().await;
    }

    #[tokio::test]
    async fn releases_immediately_on_stop_and_ignores_post_stop_activity() {
        let dir = tempfile::tempdir().expect("tempdir");
        let socket_path = dir.path().join("hold.sock");
        let server = FakeUnixHoldServer::start_ok(&socket_path).await;
        let timers = FakeClockAndTimers::new(1_000_000);
        let manager = TonboHoldManager::new(TonboHoldOptions {
            socket_path: Some(socket_path),
            hold_path: None,
            ttl_seconds: None,
            idle_window_ms: None,
            renew_interval_ms: None,
            request_timeout_ms: None,
            enabled: None,
            clock: Arc::clone(&timers) as Arc<dyn ClockPort>,
            runtime_handle: Some(tokio::runtime::Handle::current()),
            sleep_driver: Some(Arc::clone(&timers) as Arc<dyn TonboHoldSleep>),
        });

        manager.begin_work("turn-active");
        manager.flush().await;
        assert_eq!(
            server
                .snapshot()
                .iter()
                .map(|r| r.method.as_str())
                .collect::<Vec<_>>(),
            vec!["PUT"]
        );

        manager.stop().await;
        assert_eq!(
            server
                .snapshot()
                .iter()
                .map(|r| r.method.as_str())
                .collect::<Vec<_>>(),
            vec!["PUT", "DELETE"]
        );
        assert_eq!(timers.pending_count(), 0);

        manager.mark_activity("after-stop");
        manager.begin_work("after-stop-work");
        manager.flush().await;
        assert_eq!(server.snapshot().len(), 2);
        server.close().await;
    }

    #[tokio::test]
    async fn degrades_without_blocking_on_errors_and_recovers_on_next_renewal() {
        let dir = tempfile::tempdir().expect("tempdir");
        let socket_path = dir.path().join("hold.sock");
        let fail_requests = Arc::new(AtomicBool::new(true));
        let fail_clone = Arc::clone(&fail_requests);
        let server = FakeUnixHoldServer::start(&socket_path, move |_req, mut stream| {
            let should_fail = fail_clone.load(Ordering::SeqCst);
            Box::pin(async move {
                let resp = if should_fail {
                    b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 11\r\nConnection: close\r\n\r\nunavailable".as_slice()
                } else {
                    b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok".as_slice()
                };
                drop(stream.write_all(resp).await);
                drop(stream.shutdown().await);
            })
        })
        .await;

        let timers = FakeClockAndTimers::new(1_000_000);
        let manager = TonboHoldManager::new(TonboHoldOptions {
            socket_path: Some(socket_path.clone()),
            hold_path: None,
            ttl_seconds: None,
            idle_window_ms: None,
            renew_interval_ms: None,
            request_timeout_ms: None,
            enabled: None,
            clock: Arc::clone(&timers) as Arc<dyn ClockPort>,
            runtime_handle: Some(tokio::runtime::Handle::current()),
            sleep_driver: Some(Arc::clone(&timers) as Arc<dyn TonboHoldSleep>),
        });

        manager.begin_work("turn-1");
        manager.flush().await;
        assert_eq!(server.snapshot().len(), 1);

        timers.advance_by(&manager, 60_000).await;
        assert_eq!(server.snapshot().len(), 2);

        fail_requests.store(false, Ordering::SeqCst);
        timers.advance_by(&manager, 60_000).await;
        manager.stop().await;
        assert_eq!(
            server
                .snapshot()
                .iter()
                .map(|r| r.method.as_str())
                .collect::<Vec<_>>(),
            vec!["PUT", "PUT", "PUT", "DELETE"]
        );

        server.close().await;
        let closed_manager = TonboHoldManager::new(TonboHoldOptions {
            socket_path: Some(socket_path),
            hold_path: None,
            ttl_seconds: None,
            idle_window_ms: None,
            renew_interval_ms: None,
            request_timeout_ms: Some(200),
            enabled: None,
            clock: Arc::clone(&timers) as Arc<dyn ClockPort>,
            runtime_handle: Some(tokio::runtime::Handle::current()),
            sleep_driver: Some(Arc::clone(&timers) as Arc<dyn TonboHoldSleep>),
        });
        closed_manager.mark_activity("offline-socket");
        closed_manager.flush().await;
        closed_manager.stop().await;
    }

    #[tokio::test]
    async fn derives_renewal_interval_from_clamped_ttl() {
        let dir = tempfile::tempdir().expect("tempdir");
        let socket_path = dir.path().join("hold.sock");
        let server = FakeUnixHoldServer::start_ok(&socket_path).await;
        let timers = FakeClockAndTimers::new(1_000_000);

        let short_manager = TonboHoldManager::new(TonboHoldOptions {
            socket_path: Some(socket_path),
            hold_path: None,
            ttl_seconds: Some(60),
            idle_window_ms: None,
            renew_interval_ms: None,
            request_timeout_ms: None,
            enabled: None,
            clock: Arc::clone(&timers) as Arc<dyn ClockPort>,
            runtime_handle: Some(tokio::runtime::Handle::current()),
            sleep_driver: Some(Arc::clone(&timers) as Arc<dyn TonboHoldSleep>),
        });
        assert_eq!(short_manager.ttl_seconds(), 60);
        assert_eq!(short_manager.renew_interval_ms(), 20_000);

        short_manager.begin_work("short-turn");
        short_manager.flush().await;
        assert_eq!(server.snapshot().len(), 1);

        timers.advance_by(&short_manager, 19_999).await;
        assert_eq!(server.snapshot().len(), 1);

        timers.advance_by(&short_manager, 1).await;
        assert_eq!(server.snapshot().len(), 2);

        timers.advance_by(&short_manager, 20_000).await;
        assert_eq!(server.snapshot().len(), 3);

        short_manager.stop().await;
        server.close().await;
    }

    #[tokio::test]
    async fn reacquires_immediately_when_work_begins_while_delete_is_inflight_or_drops() {
        type DeleteGate = Arc<
            Mutex<
                Option<(
                    tokio::sync::oneshot::Sender<()>,
                    tokio::sync::oneshot::Receiver<bool>,
                )>,
            >,
        >;
        let dir = tempfile::tempdir().expect("tempdir");
        let socket_path = dir.path().join("hold.sock");
        let delete_count = Arc::new(AtomicUsize::new(0));
        let delete_gate: DeleteGate = Arc::new(Mutex::new(None));

        let delete_count_srv = Arc::clone(&delete_count);
        let delete_gate_srv = Arc::clone(&delete_gate);
        let server = FakeUnixHoldServer::start(&socket_path, move |req, mut stream| {
            let delete_count_inner = Arc::clone(&delete_count_srv);
            let delete_gate_inner = Arc::clone(&delete_gate_srv);
            Box::pin(async move {
                if req.method == "DELETE" && delete_count_inner.fetch_add(1, Ordering::SeqCst) < 2 {
                    let pair = delete_gate_inner.lock().take();
                    if let Some((arrived_tx, release_rx)) = pair {
                        let _sent = arrived_tx.send(());
                        let drop_conn = release_rx.await.unwrap_or(false);
                        if drop_conn {
                            drop(stream);
                            return;
                        }
                    }
                }
                drop(
                    stream
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                        )
                        .await,
                );
                drop(stream.shutdown().await);
            })
        })
        .await;

        let timers = FakeClockAndTimers::new(1_000_000);
        let manager = TonboHoldManager::new(TonboHoldOptions {
            socket_path: Some(socket_path),
            hold_path: None,
            ttl_seconds: None,
            idle_window_ms: Some(0),
            renew_interval_ms: None,
            request_timeout_ms: None,
            enabled: None,
            clock: Arc::clone(&timers) as Arc<dyn ClockPort>,
            runtime_handle: Some(tokio::runtime::Handle::current()),
            sleep_driver: Some(Arc::clone(&timers) as Arc<dyn TonboHoldSleep>),
        });

        manager.begin_work("turn-a");
        manager.flush().await;
        assert_eq!(
            server
                .snapshot()
                .iter()
                .map(|r| r.method.as_str())
                .collect::<Vec<_>>(),
            vec!["PUT"]
        );

        let (arrived_tx, arrived_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        *delete_gate.lock() = Some((arrived_tx, release_rx));
        manager.end_work("turn-a");
        arrived_rx.await.expect("first delete arrived");
        manager.begin_work("turn-b");
        release_tx.send(false).expect("release first delete");
        manager.flush().await;
        assert_eq!(
            server
                .snapshot()
                .iter()
                .map(|r| r.method.as_str())
                .collect::<Vec<_>>(),
            vec!["PUT", "DELETE", "PUT"]
        );

        let (arrived_tx, arrived_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        *delete_gate.lock() = Some((arrived_tx, release_rx));
        manager.end_work("turn-b");
        arrived_rx.await.expect("second delete arrived");
        manager.begin_work("turn-c");
        release_tx.send(true).expect("drop second delete");
        manager.flush().await;
        assert_eq!(
            server
                .snapshot()
                .iter()
                .map(|r| r.method.as_str())
                .collect::<Vec<_>>(),
            vec!["PUT", "DELETE", "PUT", "DELETE", "PUT"]
        );

        manager.stop().await;
        server.close().await;
    }
}
