#[cfg(unix)]
use crate::ipc::DaemonRunMetadata;
#[cfg(unix)]
use lody_app::ApplicationService;
#[cfg(unix)]
use lody_telemetry::{ParityTraceEvent, ResultObserveExt as _, emit_parity_event};
#[cfg(unix)]
use std::fs;
#[cfg(unix)]
use std::future::Future;
#[cfg(unix)]
use std::io::{self, Read};
#[cfg(unix)]
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::sync::Arc;
use std::time::Duration;
use tokio_util::sync::CancellationToken;
#[cfg(unix)]
use tokio_util::task::TaskTracker;

/// Default total shutdown budget for a foreground local daemon (HTTP graceful
/// drain + subsystem task teardown + service drain). Stays well below
/// Electron's `CLI_QUIT_GRACE_MS` (10s).
pub const DEFAULT_DAEMON_SHUTDOWN_BUDGET: Duration = Duration::from_secs(5);

/// Lifecycle options for a foreground local daemon instance.
#[derive(Debug, Clone, Default)]
pub struct LocalDaemonOptions {
    /// Watch stdin on a detached thread and trigger graceful shutdown on EOF.
    /// Must only be enabled when a supervisor explicitly keeps the stdin pipe open.
    pub exit_on_stdin_eof: bool,
    /// Total shutdown budget covering HTTP graceful drain and teardown cleanup.
    pub shutdown_budget: Option<Duration>,
    /// Optional external cancellation token (used by embedded callers and tests).
    pub external_shutdown: Option<CancellationToken>,
}

#[cfg(unix)]
pub(crate) struct EntryTaskScope {
    pub(crate) cancel: CancellationToken,
    pub(crate) tracker: TaskTracker,
}

#[cfg(unix)]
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

#[cfg(unix)]
impl Drop for EntryTaskScope {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

/// Spawns a detached OS thread that watches `stdin` for EOF and cancels
/// `shutdown` once the managing parent process closes the pipe or exits.
/// Runs outside the Tokio blocking pool so a normal SIGTERM exit while stdin
/// remains open never blocks runtime teardown.
#[cfg(unix)]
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

/// Runs the probe and control HTTP servers until `cancel` triggers (or either
/// server exits unexpectedly), then bounds their graceful drain to `http_grace`
/// before aborting any stalled keep-alive or streaming connections.
#[cfg(unix)]
pub(crate) async fn run_http_servers_with_bounded_shutdown<PF, CF>(
    probe_srv: PF,
    control_srv: CF,
    cancel: CancellationToken,
    http_grace: Duration,
) where
    PF: Future<Output = io::Result<()>> + Send + 'static,
    CF: Future<Output = io::Result<()>> + Send + 'static,
{
    let mut probe_task = Some(tokio::spawn(probe_srv));
    let mut control_task = Some(tokio::spawn(control_srv));

    tokio::select! {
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
            cancel.cancel();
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
            cancel.cancel();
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
        tokio::join!(probe_fut, control_fut);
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
    }
}

#[cfg(unix)]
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
    pub(crate) remote_handle: Option<Arc<dyn lody_app::RemoteSyncHandle>>,
}

#[cfg(unix)]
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
            remote_handle: None,
        }
    }

    pub(crate) async fn shutdown(mut self, entry_scope: EntryTaskScope, budget: Duration) {
        entry_scope.cancel.cancel();
        if let Some(rh) = self.remote_handle.take() {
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
            if let Some(ref probe_path) = self.probe_path {
                fs::remove_file(probe_path).log_trace_if_err("ipc.rm_probe_file");
            }
            if let Some(ref control_path) = self.control_path {
                fs::remove_file(control_path).log_trace_if_err("ipc.rm_control_file");
            }
            if let Some(ref dp_path) = self.dp_path {
                fs::remove_file(dp_path).log_trace_if_err("ipc.rm_dp_file");
            }
            if let Some(ref term_path) = self.term_path {
                fs::remove_file(term_path).log_trace_if_err("ipc.rm_term_file");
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
