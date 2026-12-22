use crate::ipc::DaemonRunMetadata;
use lody_app::{ApplicationService, PortError, PortErrorKind, PortResult};
use lody_telemetry::{ParityTraceEvent, ResultObserveExt as _, emit_parity_event};
use std::fs;
use std::future::Future;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio_util::sync::CancellationToken;
use tokio_util::task::TaskTracker;

/// Default total shutdown budget for a foreground local daemon (HTTP graceful
/// drain + subsystem task teardown + service drain). Stays well below
/// Electron's `CLI_QUIT_GRACE_MS` (10s).
pub const DEFAULT_DAEMON_SHUTDOWN_BUDGET: Duration = Duration::from_secs(5);

/// Resolved cloud sync bridge and optional confirmed account user id.
pub type DeferredRemoteSyncResult = Option<(Arc<dyn lody_app::RemoteSyncBridge>, Option<String>)>;

/// Boxed future returned by [`DeferredRemoteSyncResolver::resolve`].
pub type DeferredRemoteSyncFuture<'a> =
    std::pin::Pin<Box<dyn Future<Output = DeferredRemoteSyncResult> + Send + 'a>>;

/// Resolves an embedded daemon's cloud sync bridge and confirmed account user id asynchronously
/// after local IPC is already serving so slow/hanging cloud endpoints never block local startup.
pub trait DeferredRemoteSyncResolver: Send + Sync {
    fn resolve(&self, machine_id: String) -> DeferredRemoteSyncFuture<'_>;
}

/// Lifecycle options for a foreground local daemon instance.
#[derive(Clone, Default)]
pub struct LocalDaemonOptions {
    /// Watch stdin on a detached thread and trigger graceful shutdown on EOF.
    /// Must only be enabled when a supervisor explicitly keeps the stdin pipe open.
    pub exit_on_stdin_eof: bool,
    /// Total shutdown budget covering HTTP graceful drain and teardown cleanup.
    pub shutdown_budget: Option<Duration>,
    /// Optional external cancellation token (used by embedded callers and tests).
    pub external_shutdown: Option<CancellationToken>,
    /// Skip acquiring `app-server.lock` when an embedding host (`lody-app-server`) already owns it.
    pub skip_data_dir_lock: bool,
    /// Skip installing process-wide SIGINT/SIGTERM signal handlers when embedded;
    /// the host drives shutdown via `external_shutdown`.
    pub skip_signal_handlers: bool,
    /// Optional watch channel updated to `true` once sockets are bound and `run/daemon.json` is written.
    pub ready_tx: Option<tokio::sync::watch::Sender<bool>>,
    /// When true (DesktopHost-managed mode), never fall back to standalone CLI `credentials.json` on disk.
    pub desktop_host_managed: bool,
    /// Confirmed DesktopHost user id for `desktop_host_managed` mode (used when cloud catalog is
    /// temporarily unavailable at startup so local identity never falls back to disk `credentials.json`).
    pub authenticated_user_id: Option<String>,
    /// Optional background cloud resolver invoked after local IPC is ready so slow cloud auth/catalog
    /// cannot delay local daemon availability.
    pub deferred_remote_sync: Option<Arc<dyn DeferredRemoteSyncResolver>>,
    /// Shared live indicator flipped to `true` once cloud sync attaches (foreground or background).
    pub cloud_sync_active_flag: Option<Arc<std::sync::atomic::AtomicBool>>,
    /// Optional watch channel signaled `true` once deferred cloud resolution finishes (attached or skipped).
    pub cloud_sync_settled_tx: Option<tokio::sync::watch::Sender<bool>>,
}

impl std::fmt::Debug for LocalDaemonOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LocalDaemonOptions")
            .field("exit_on_stdin_eof", &self.exit_on_stdin_eof)
            .field("shutdown_budget", &self.shutdown_budget)
            .field("external_shutdown", &self.external_shutdown.is_some())
            .field("skip_data_dir_lock", &self.skip_data_dir_lock)
            .field("skip_signal_handlers", &self.skip_signal_handlers)
            .field("ready_tx", &self.ready_tx.is_some())
            .field("desktop_host_managed", &self.desktop_host_managed)
            .field("authenticated_user_id", &self.authenticated_user_id)
            .field("deferred_remote_sync", &self.deferred_remote_sync.is_some())
            .field(
                "cloud_sync_active_flag",
                &self.cloud_sync_active_flag.is_some(),
            )
            .field(
                "cloud_sync_settled_tx",
                &self.cloud_sync_settled_tx.is_some(),
            )
            .finish()
    }
}

pub(crate) struct EntryTaskScope {
    pub(crate) cancel: CancellationToken,
    pub(crate) tracker: TaskTracker,
}

impl EntryTaskScope {
    pub(crate) fn new() -> Self {
        Self::with_token(CancellationToken::new())
    }

    pub(crate) fn with_token(cancel: CancellationToken) -> Self {
        Self {
            cancel,
            tracker: TaskTracker::new(),
        }
    }
}

impl Drop for EntryTaskScope {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

/// Spawns a detached OS thread that watches `stdin` for EOF and cancels
/// `shutdown` once the managing parent process closes the pipe or exits.
/// Runs outside the Tokio blocking pool so a normal SIGTERM exit while stdin
/// remains open never blocks runtime teardown.
pub(crate) fn spawn_parent_stdin_eof_watcher(shutdown: CancellationToken) {
    let spawn_res = std::thread::Builder::new()
        .name("lody-parent-eof".to_string())
        .spawn(move || {
            let mut stdin = io::stdin().lock();
            let mut buf = [0u8; 64];
            loop {
                match stdin.read(&mut buf) {
                    Ok(0) => {
                        lody_telemetry::tracing::info!(
                            "managed parent stdin reached EOF; shutting down daemon"
                        );
                        shutdown.cancel();
                        break;
                    }
                    Ok(_) => continue,
                    Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                    Err(err) => {
                        lody_telemetry::tracing::info!(
                            error = %err,
                            "managed parent stdin closed with error; shutting down daemon"
                        );
                        shutdown.cancel();
                        break;
                    }
                }
            }
        });
    spawn_res.log_warn_if_err("ipc.spawn_parent_eof_watcher");
}

/// Runs the probe, control, and optional MCP HTTP servers until `cancel` triggers
/// (or any server exits unexpectedly), then bounds their graceful drain to
/// `http_grace` before aborting any stalled keep-alive or streaming connections.
/// Returns `Err` when a server exited unexpectedly before shutdown was requested
/// so the daemon exits non-zero and its supervisor restarts it with a fresh MCP
/// listener.
pub(crate) async fn run_http_servers_with_bounded_shutdown<PF, CF>(
    probe_srv: PF,
    control_srv: CF,
    mut mcp_task: Option<tokio::task::JoinHandle<()>>,
    cancel: CancellationToken,
    http_grace: Duration,
) -> PortResult<()>
where
    PF: Future<Output = io::Result<()>> + Send + 'static,
    CF: Future<Output = io::Result<()>> + Send + 'static,
{
    let mut probe_task = Some(tokio::spawn(probe_srv));
    let mut control_task = Some(tokio::spawn(control_srv));
    let mut unexpected_exit: Option<&'static str> = None;

    tokio::select! {
        biased;
        _ = cancel.cancelled() => {}
        res = async {
            match probe_task.as_mut() {
                Some(task) => task.await,
                None => std::future::pending().await,
            }
        } => {
            probe_task = None;
            match res {
                Ok(inner) => inner.log_warn_if_err("ipc.probe_serve"),
                Err(err) => lody_telemetry::tracing::warn!(error = %err, "probe server task failed"),
            }
            if !cancel.is_cancelled() {
                unexpected_exit = Some("local probe HTTP server exited unexpectedly");
                cancel.cancel();
            }
        }
        res = async {
            match control_task.as_mut() {
                Some(task) => task.await,
                None => std::future::pending().await,
            }
        } => {
            control_task = None;
            match res {
                Ok(inner) => inner.log_warn_if_err("ipc.control_serve"),
                Err(err) => lody_telemetry::tracing::warn!(error = %err, "control server task failed"),
            }
            if !cancel.is_cancelled() {
                unexpected_exit = Some("local control HTTP server exited unexpectedly");
                cancel.cancel();
            }
        }
        res = async {
            match mcp_task.as_mut() {
                Some(task) => task.await,
                None => std::future::pending().await,
            }
        } => {
            mcp_task = None;
            match res {
                Ok(()) => lody_telemetry::tracing::warn!("local MCP HTTP server exited unexpectedly"),
                Err(err) => lody_telemetry::tracing::warn!(error = %err, "local MCP HTTP server task failed"),
            }
            if !cancel.is_cancelled() {
                unexpected_exit = Some("local MCP HTTP server exited unexpectedly");
                cancel.cancel();
            }
        }
    }

    let drain_http = async {
        let probe_fut = async {
            if let Some(task) = probe_task.as_mut() {
                match task.await {
                    Ok(inner) => inner.log_warn_if_err("ipc.probe_serve"),
                    Err(err) => {
                        lody_telemetry::tracing::warn!(error = %err, "probe server task failed");
                    }
                }
                probe_task = None;
            }
        };
        let control_fut = async {
            if let Some(task) = control_task.as_mut() {
                match task.await {
                    Ok(inner) => inner.log_warn_if_err("ipc.control_serve"),
                    Err(err) => {
                        lody_telemetry::tracing::warn!(error = %err, "control server task failed");
                    }
                }
                control_task = None;
            }
        };
        let mcp_fut = async {
            if let Some(task) = mcp_task.as_mut() {
                task.await.log_warn_if_err("ipc.mcp_task_join");
                mcp_task = None;
            }
        };
        tokio::join!(probe_fut, control_fut, mcp_fut);
    };
    if tokio::time::timeout(http_grace, drain_http).await.is_err() {
        lody_telemetry::tracing::warn!(
            budget_ms = http_grace.as_millis() as u64,
            "local IPC HTTP graceful shutdown timed out; aborting remaining connections"
        );
        if let Some(task) = probe_task.take() {
            task.abort();
        }
        if let Some(task) = control_task.take() {
            task.abort();
        }
        if let Some(task) = mcp_task.take() {
            task.abort();
        }
    }

    match unexpected_exit {
        Some(reason) => Err(PortError::new(PortErrorKind::Unavailable, reason)),
        None => Ok(()),
    }
}

pub(crate) struct DaemonCleanupState {
    pub(crate) data_dir: PathBuf,
    pub(crate) my_pid: u32,
    pub(crate) service: Arc<dyn ApplicationService>,
    pub(crate) machine_id: Option<String>,
    pub(crate) probe_path: Option<PathBuf>,
    pub(crate) control_path: Option<PathBuf>,
    pub(crate) dp_path: Option<PathBuf>,
    pub(crate) term_path: Option<PathBuf>,
    pub(crate) run_file: Option<PathBuf>,
    pub(crate) run_file_written: bool,
    pub(crate) mcp_task: Option<tokio::task::JoinHandle<()>>,
    pub(crate) term_task: Option<tokio::task::JoinHandle<()>>,
    pub(crate) dp_task: Option<tokio::task::JoinHandle<()>>,
    pub(crate) data_plane_sync: Option<Arc<dyn lody_app::DataPlaneSyncPort>>,
    pub(crate) dp_broadcaster: Option<crate::data_plane::DataPlaneBroadcaster>,
    pub(crate) remote_handle: Arc<parking_lot::Mutex<Option<Arc<dyn lody_app::RemoteSyncHandle>>>>,
}

impl DaemonCleanupState {
    pub(crate) fn new(data_dir: &Path, my_pid: u32, service: Arc<dyn ApplicationService>) -> Self {
        Self {
            data_dir: data_dir.to_path_buf(),
            my_pid,
            service,
            machine_id: None,
            probe_path: None,
            control_path: None,
            dp_path: None,
            term_path: None,
            run_file: None,
            run_file_written: false,
            mcp_task: None,
            term_task: None,
            dp_task: None,
            data_plane_sync: None,
            dp_broadcaster: None,
            remote_handle: Arc::new(parking_lot::Mutex::new(None)),
        }
    }

    pub(crate) async fn shutdown(mut self, entry_scope: EntryTaskScope, budget: Duration) {
        entry_scope.cancel.cancel();
        if let Some(dp) = self.data_plane_sync.take() {
            dp.clear_push_sink();
        }
        if let Some(broadcaster) = self.dp_broadcaster.take() {
            broadcaster.clear_callbacks();
        }
        if let Some(rh) = self.remote_handle.lock().take() {
            rh.shutdown();
        }
        let tasks_budget = (budget / 2).max(Duration::from_millis(25)).min(budget);
        let drain_budget = budget.saturating_sub(tasks_budget);

        let mut term_task = self.term_task.take();
        let mut dp_task = self.dp_task.take();
        let mut mcp_task = self.mcp_task.take();
        entry_scope.tracker.close();

        let join_subsystems = async {
            let term_fut = async {
                if let Some(task) = term_task.as_mut() {
                    task.await.log_warn_if_err("ipc.terminal_task_join");
                    term_task = None;
                }
            };
            let dp_fut = async {
                if let Some(task) = dp_task.as_mut() {
                    task.await.log_warn_if_err("ipc.data_plane_task_join");
                    dp_task = None;
                }
            };
            let mcp_fut = async {
                if let Some(task) = mcp_task.as_mut() {
                    task.await.log_warn_if_err("ipc.mcp_task_join");
                    mcp_task = None;
                }
            };
            let scope_fut = entry_scope.tracker.wait();
            tokio::join!(term_fut, dp_fut, mcp_fut, scope_fut);
        };
        if tokio::time::timeout(tasks_budget, join_subsystems)
            .await
            .is_err()
        {
            lody_telemetry::tracing::warn!(
                budget_ms = tasks_budget.as_millis() as u64,
                "daemon subsystem shutdown timed out; aborting remaining tasks"
            );
            if let Some(task) = term_task.take() {
                task.abort();
            }
            if let Some(task) = dp_task.take() {
                task.abort();
            }
            if let Some(task) = mcp_task.take() {
                task.abort();
            }
        }
        if let Some(rh) = self.remote_handle.lock().take() {
            rh.shutdown();
        }

        let svc_for_drain = Arc::clone(&self.service);
        let drain_handle = tokio::task::spawn_blocking(move || svc_for_drain.drain_for_shutdown());
        match tokio::time::timeout(drain_budget, drain_handle).await {
            Ok(join_res) => join_res.log_warn_if_err("ipc.drain_shutdown_join"),
            Err(_) => {
                lody_telemetry::tracing::warn!(
                    budget_ms = drain_budget.as_millis() as u64,
                    "daemon service drain timed out during shutdown"
                );
            }
        }

        let owns_run_file = DaemonRunMetadata::read(&self.data_dir)
            .is_some_and(|m| m.pid == self.my_pid)
            || !self.run_file_written;
        if owns_run_file {
            if self.run_file_written
                && let Some(ref run_file) = self.run_file
            {
                fs::remove_file(run_file).log_trace_if_err("ipc.rm_run_file");
            }
            for endpoint_path in [
                self.probe_path.as_ref(),
                self.control_path.as_ref(),
                self.dp_path.as_ref(),
                self.term_path.as_ref(),
            ]
            .into_iter()
            .flatten()
            {
                let text = endpoint_path.to_string_lossy();
                if !text.starts_with(r"\\.\pipe\") && !text.starts_with("//./pipe/") {
                    fs::remove_file(endpoint_path).log_trace_if_err("ipc.rm_endpoint_file");
                }
            }
        }
        if self.run_file_written
            && let Some(machine_id) = self.machine_id.take()
        {
            emit_parity_event(&ParityTraceEvent::DaemonStopped {
                machine_id,
                pid: self.my_pid,
            });
        }
    }
}

/// True when the process a `daemon.json` names is gone and no lock a running daemon holds for its
/// whole life is held: the record is what a crash or power loss leaves behind. A held lock, a
/// live process or a lock that cannot be probed keeps the record, since the daemon may be alive.
pub(crate) fn recorded_daemon_is_gone(
    meta: &DaemonRunMetadata,
    data_dir: &Path,
    locks_dir: &Path,
) -> bool {
    !process_is_alive(meta.pid)
        && ![
            data_dir.join("app-server.lock"),
            locks_dir.join("online-host.lock"),
            locks_dir.join("storage.lock"),
        ]
        .iter()
        .any(|path| daemon_lock_is_held(path))
}

/// Removes the record `meta` was read from, unless a newer daemon has replaced it since.
pub(crate) fn remove_stale_run_record(
    data_dir: &Path,
    meta: &DaemonRunMetadata,
) -> Result<(), String> {
    let unchanged = DaemonRunMetadata::read(data_dir)
        .is_none_or(|now| now.pid == meta.pid && now.started_at == meta.started_at);
    if !unchanged {
        return Ok(());
    }
    match fs::remove_file(DaemonRunMetadata::file_path(data_dir)) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(format!("remove stale lody daemon record: {err}")),
    }
}

fn daemon_lock_is_held(path: &Path) -> bool {
    let file = match fs::OpenOptions::new().read(true).write(true).open(path) {
        Ok(file) => file,
        Err(err) => return err.kind() != io::ErrorKind::NotFound,
    };
    let mut lock = fd_lock::RwLock::new(file);
    // Any failure to take the lock, not only contention, keeps the record: the holder may be alive.
    lock.try_write().is_err()
}

fn process_is_alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        let Some(pid) = i32::try_from(pid)
            .ok()
            .and_then(rustix::process::Pid::from_raw)
        else {
            return false;
        };
        match rustix::process::test_kill_process(pid) {
            Ok(()) => true,
            // Alive, but owned by someone this user cannot signal.
            Err(err) => err == rustix::io::Errno::PERM,
        }
    }
    #[cfg(windows)]
    {
        lody_win_pipe_acl::is_process_alive(pid)
    }
    #[cfg(not(any(unix, windows)))]
    {
        drop(pid);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn unexpected_mcp_task_exit_cancels_daemon_and_returns_unavailable_error() {
        let cancel = CancellationToken::new();
        let probe_cancel = cancel.clone();
        let control_cancel = cancel.clone();
        let (mcp_fail_tx, mcp_fail_rx) = tokio::sync::oneshot::channel::<()>();
        let mcp_task = tokio::spawn(async move {
            mcp_fail_rx.await.expect("mcp failure signal");
        });

        let runner = tokio::spawn(run_http_servers_with_bounded_shutdown(
            async move {
                probe_cancel.cancelled().await;
                Ok(())
            },
            async move {
                control_cancel.cancelled().await;
                Ok(())
            },
            Some(mcp_task),
            cancel.clone(),
            Duration::from_secs(1),
        ));

        mcp_fail_tx.send(()).expect("send mcp failure signal");
        let outcome = tokio::time::timeout(Duration::from_secs(2), runner)
            .await
            .expect("daemon lifecycle should finish promptly when MCP server dies")
            .expect("runner task should not panic");

        assert!(
            cancel.is_cancelled(),
            "unexpected MCP server exit must cancel the daemon so its supervisor restarts both"
        );
        let err = outcome.expect_err("unexpected MCP exit must return an error");
        assert_eq!(err.kind, PortErrorKind::Unavailable);
        assert!(err.message.contains("MCP HTTP server"));
    }

    #[tokio::test]
    async fn graceful_cancel_drains_mcp_task_and_returns_ok() {
        let cancel = CancellationToken::new();
        let probe_cancel = cancel.clone();
        let control_cancel = cancel.clone();
        let mcp_cancel = cancel.clone();
        let (mcp_drained_tx, mcp_drained_rx) = tokio::sync::oneshot::channel::<()>();
        let mcp_task = tokio::spawn(async move {
            mcp_cancel.cancelled().await;
            mcp_drained_tx.send(()).expect("send mcp drained signal");
        });

        let runner = tokio::spawn(run_http_servers_with_bounded_shutdown(
            async move {
                probe_cancel.cancelled().await;
                Ok(())
            },
            async move {
                control_cancel.cancelled().await;
                Ok(())
            },
            Some(mcp_task),
            cancel.clone(),
            Duration::from_secs(1),
        ));

        cancel.cancel();
        let outcome = tokio::time::timeout(Duration::from_secs(2), runner)
            .await
            .expect("graceful shutdown should complete")
            .expect("runner task should not panic");

        assert!(outcome.is_ok(), "graceful cancellation must return Ok(())");
        mcp_drained_rx
            .await
            .expect("mcp_task should finish draining before returning");
    }
}

/// `daemon stop` against the record a crashed daemon leaves behind.
#[cfg(test)]
#[cfg(unix)]
mod stop_stale_record_tests {
    use super::*;
    use lody_app::ClockPort;
    use lody_ports::{EpochMs, MonotonicMs};
    use std::sync::atomic::{AtomicU64, Ordering};

    /// Every read moves a second forward, so the stop deadline passes without real waiting.
    struct SteppingClock(AtomicU64);

    impl ClockPort for SteppingClock {
        fn now_epoch_ms(&self) -> EpochMs {
            EpochMs(self.0.fetch_add(1_000, Ordering::SeqCst))
        }
        fn now_monotonic_ms(&self) -> MonotonicMs {
            MonotonicMs(self.0.fetch_add(1_000, Ordering::SeqCst))
        }
        fn now_iso_utc(&self) -> String {
            "1970-01-01T00:00:00Z".to_string()
        }
    }

    /// No Unix system assigns this pid, so no process answers to it.
    const UNUSED_PID: u32 = i32::MAX as u32 - 1;

    struct Fixture {
        dir: tempfile::TempDir,
    }

    impl Fixture {
        fn with_record(pid: u32) -> Self {
            let dir = tempfile::tempdir().expect("tempdir");
            let run = dir.path().join("run");
            fs::create_dir_all(&run).expect("run dir");
            fs::create_dir_all(dir.path().join("locks")).expect("locks dir");
            let meta = DaemonRunMetadata {
                pid,
                socket_path: run.join("p.sock").to_string_lossy().into_owned(),
                control_socket_path: run.join("c.sock").to_string_lossy().into_owned(),
                version: "0.0.0-test".to_string(),
                started_at: "2026-12-21T00:00:00Z".to_string(),
                token: Some("synthetic-token".to_string()),
                data_plane_socket_path: None,
                terminal_socket_path: None,
            };
            fs::write(
                DaemonRunMetadata::file_path(dir.path()),
                serde_json::to_vec(&meta).expect("encode record"),
            )
            .expect("write record");
            Self { dir }
        }

        fn data_dir(&self) -> &Path {
            self.dir.path()
        }

        fn locks_dir(&self) -> PathBuf {
            self.dir.path().join("locks")
        }

        fn record_exists(&self) -> bool {
            DaemonRunMetadata::file_path(self.data_dir()).exists()
        }

        /// The files a running daemon holds, present but unheld, as after its process died.
        fn leave_released_lock_files(&self) {
            for path in [
                self.data_dir().join("app-server.lock"),
                self.locks_dir().join("online-host.lock"),
                self.locks_dir().join("storage.lock"),
            ] {
                fs::write(path, b"").expect("lock file");
            }
        }

        fn stop(&self) -> Result<(), String> {
            crate::stop_running_daemon(
                self.data_dir(),
                &self.locks_dir(),
                &SteppingClock(AtomicU64::new(0)),
            )
        }
    }

    /// Holds the lock like a running daemon until the guard drops. The lock object is leaked
    /// so the guard can outlive this function.
    fn hold(path: &Path) -> fd_lock::RwLockWriteGuard<'static, fs::File> {
        let file = fs::OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(path)
            .expect("open lock file");
        let lock = Box::leak(Box::new(fd_lock::RwLock::new(file)));
        lock.try_write().expect("take lock")
    }

    #[test]
    fn a_record_left_by_a_dead_daemon_with_released_locks_counts_as_stopped_and_is_cleaned() {
        let fixture = Fixture::with_record(UNUSED_PID);
        fixture.leave_released_lock_files();

        fixture.stop().expect("a crashed daemon is already stopped");

        assert!(!fixture.record_exists());
    }

    #[test]
    fn a_dead_pid_does_not_stop_a_held_daemon_lock_from_failing_the_stop() {
        let fixture = Fixture::with_record(UNUSED_PID);
        fixture.leave_released_lock_files();
        let _held = hold(&fixture.locks_dir().join("online-host.lock"));

        let err = fixture.stop().expect_err("a held lock means a live daemon");

        assert!(err.contains("timed out"), "{err}");
        assert!(fixture.record_exists());
    }

    #[test]
    fn a_live_process_with_no_answering_daemon_still_fails_the_stop() {
        let fixture = Fixture::with_record(std::process::id());
        fixture.leave_released_lock_files();

        let err = fixture.stop().expect_err("the recorded process is alive");

        assert!(err.contains("timed out"), "{err}");
        assert!(fixture.record_exists());
    }
}
