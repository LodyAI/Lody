//! Process spawning, stderr ring-buffer draining, and graceful tree shutdown.

use super::reader::{BoundedLine, read_bounded_line};
use lody_ports::{AcpFailure, SteerVerdict};
use lody_telemetry::{ResultObserveExt as _, acp_span};
use parking_lot::{Condvar, Mutex};
use serde_json::Value;
use std::collections::{BTreeMap, VecDeque};
use std::io::{BufReader, Write};
use std::path::Path;
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::thread::{self, JoinHandle};
use std::time::Duration;

const MAX_ACP_STDERR_TAIL_LINES: usize = 16;
const MAX_ACP_STDERR_LINE_CHARS: usize = 512;
const MAX_ACP_STDERR_LINE_BYTES: usize = 64 * 1024;
const ACP_WRITE_QUEUE_CAPACITY: usize = 512;

pub const V2_SESSION_CLOSE_TIMEOUT: Duration = Duration::from_secs(5);
pub const GRACEFUL_TERM_TIMEOUT: Duration = Duration::from_secs(3);
pub const FORCE_KILL_WAIT_TIMEOUT: Duration = Duration::from_secs(3);
pub const STDERR_JOIN_TIMEOUT: Duration = Duration::from_millis(500);
const WRITER_JOIN_TIMEOUT: Duration = Duration::from_millis(250);
const EXIT_CODE_POLL_TIMEOUT: Duration = Duration::from_secs(2);

fn is_acp_stderr_error_line(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    lower.contains("error")
        || lower.contains("fatal")
        || lower.contains("panic")
        || lower.contains("exception")
        || lower.contains("traceback")
        || lower.contains("unauthorized")
        || lower.contains("econnrefused")
        || lower.contains("enoent")
        || lower.contains("status 401")
        || lower.contains("status 403")
        || lower.contains("status 500")
}

fn truncate_stderr_line(line: &str) -> String {
    let trimmed = line.trim();
    if trimmed.chars().count() <= MAX_ACP_STDERR_LINE_CHARS {
        return trimmed.to_string();
    }
    let mut out: String = trimmed.chars().take(MAX_ACP_STDERR_LINE_CHARS).collect();
    out.push_str("...");
    out
}

pub(crate) enum WriteErrorSink {
    Rpc(mpsc::Sender<Result<Value, AcpFailure>>),
    Steer(mpsc::Sender<Result<SteerVerdict, AcpFailure>>),
}

impl WriteErrorSink {
    fn notify(self, failure: AcpFailure) {
        match self {
            Self::Rpc(tx) => {
                tx.send(Err(failure)).log_trace_if_err("acp.write_err_rpc");
            }
            Self::Steer(tx) => {
                tx.send(Err(failure))
                    .log_trace_if_err("acp.write_err_steer");
            }
        }
    }
}

struct WriteRequest {
    bytes: Vec<u8>,
    on_error: Option<WriteErrorSink>,
}

pub(crate) struct SignalOnDrop(pub(crate) Arc<(Mutex<bool>, Condvar)>);

impl Drop for SignalOnDrop {
    fn drop(&mut self) {
        let (lock, cvar) = &*self.0;
        *lock.lock() = true;
        cvar.notify_all();
    }
}

pub(crate) fn wait_done_signal(signal: &(Mutex<bool>, Condvar), timeout: Duration) -> bool {
    let (lock, cvar) = signal;
    let mut done = lock.lock();
    if !*done && cvar.wait_for(&mut done, timeout).timed_out() {
        return *done;
    }
    *done
}

pub(crate) fn serialize_json_line(payload: &Value) -> Result<Vec<u8>, AcpFailure> {
    let mut encoded = serde_json::to_vec(payload).map_err(|e| AcpFailure::TransportIo {
        operation: "jsonrpc_serialize".to_string(),
        detail: e.to_string(),
    })?;
    encoded.push(b'\n');
    Ok(encoded)
}

pub(crate) struct ProcessSupervisor {
    pid: u32,
    adapter_id: String,
    write_tx: Mutex<Option<mpsc::SyncSender<WriteRequest>>>,
    write_closed: Arc<AtomicBool>,
    writer_done: Arc<(Mutex<bool>, Condvar)>,
    writer_join: Mutex<Option<JoinHandle<()>>>,
    child: Mutex<Child>,
    exit_cache: Mutex<Option<Option<i32>>>,
    pgid_cleaned: AtomicBool,
    closing: AtomicBool,
    watchdog_stop: Arc<(Mutex<bool>, Condvar)>,
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
    external_mcp_credentials: AtomicBool,
    stderr_done: Arc<(Mutex<bool>, Condvar)>,
    stderr_join: Mutex<Option<JoinHandle<()>>>,
    #[cfg_attr(not(windows), allow(dead_code))]
    _job: Option<lody_win_pipe_acl::JobObject>,
}

pub(crate) type V2SessionCloseHook<'a> = (&'a dyn Fn(Duration) -> Result<(), AcpFailure>, Duration);

/// Applies a child environment map to `cmd`, clearing inherited vars when `env`
/// carries an explicit `PATH` or removing `removed_when_inheriting` otherwise.
pub(crate) fn apply_child_env(
    cmd: &mut Command,
    env: &BTreeMap<String, String>,
    removed_when_inheriting: &[&str],
) {
    if env.keys().any(|k| k.eq_ignore_ascii_case("PATH")) {
        cmd.env_clear();
    } else {
        for key in removed_when_inheriting {
            cmd.env_remove(key);
        }
    }
    cmd.envs(env);
}

impl ProcessSupervisor {
    pub(crate) fn spawn(
        command: &Path,
        args: &[String],
        cwd: Option<&Path>,
        env: &BTreeMap<String, String>,
        adapter_id: &str,
    ) -> Result<(Arc<Self>, ChildStdout), AcpFailure> {
        Self::spawn_with_env_removals(command, args, cwd, env, &[], adapter_id)
    }

    pub(crate) fn spawn_with_env_removals(
        command: &Path,
        args: &[String],
        cwd: Option<&Path>,
        env: &BTreeMap<String, String>,
        removed_when_inheriting: &[&str],
        adapter_id: &str,
    ) -> Result<(Arc<Self>, ChildStdout), AcpFailure> {
        let _span = acp_span("spawn_process", adapter_id).entered();
        let mut cmd = Command::new(command);
        apply_child_env(&mut cmd, env, removed_when_inheriting);
        cmd.args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(dir) = cwd {
            cmd.current_dir(dir);
        }

        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }

        let mut child = cmd.spawn().map_err(|e| {
            lody_telemetry::tracing::warn!(
                adapter_id = %adapter_id,
                command = %command.display(),
                error = %e,
                "failed spawning acp process"
            );
            AcpFailure::ProcessSpawn {
                command: command.to_string_lossy().into_owned(),
                detail: e.to_string(),
                os_errno: e.raw_os_error(),
            }
        })?;

        let pid = child.id();
        #[cfg(windows)]
        let job = if should_assign_kill_on_close_job(adapter_id) {
            match lody_win_pipe_acl::JobObject::new_kill_on_close() {
                Ok(job) => {
                    if let Err(err) = job.assign_child(&child) {
                        lody_telemetry::tracing::warn!(
                            adapter_id = %adapter_id,
                            pid = pid,
                            error = %err,
                            "failed to assign acp process to Windows Job Object"
                        );
                        None
                    } else {
                        Some(job)
                    }
                }
                Err(err) => {
                    lody_telemetry::tracing::warn!(
                        adapter_id = %adapter_id,
                        pid = pid,
                        error = %err,
                        "failed to create Windows Job Object for acp process"
                    );
                    None
                }
            }
        } else {
            None
        };
        #[cfg(not(windows))]
        let job: Option<lody_win_pipe_acl::JobObject> = None;

        lody_telemetry::tracing::debug!(
            adapter_id = %adapter_id,
            command = %command.display(),
            pid = pid,
            "spawned acp process"
        );

        let stderr = child.stderr.take();
        let stdin = match child.stdin.take() {
            Some(s) => s,
            None => {
                child.kill().log_trace_if_err("acp.missing_stdin_kill");
                child.wait().log_trace_if_err("acp.missing_stdin_wait");
                return Err(AcpFailure::TransportIo {
                    operation: "spawn_acp_stdin".to_string(),
                    detail: "missing acp stdin".to_string(),
                });
            }
        };
        let stdout = match child.stdout.take() {
            Some(s) => s,
            None => {
                child.kill().log_trace_if_err("acp.missing_stdout_kill");
                child.wait().log_trace_if_err("acp.missing_stdout_wait");
                return Err(AcpFailure::TransportIo {
                    operation: "spawn_acp_stdout".to_string(),
                    detail: "missing acp stdout".to_string(),
                });
            }
        };

        let (write_tx, write_rx) = mpsc::sync_channel::<WriteRequest>(ACP_WRITE_QUEUE_CAPACITY);
        let write_closed = Arc::new(AtomicBool::new(false));
        let writer_done = Arc::new((Mutex::new(false), Condvar::new()));
        let writer_handle = {
            let write_closed_clone = Arc::clone(&write_closed);
            let writer_done_clone = Arc::clone(&writer_done);
            let adapter_owned = adapter_id.to_string();
            thread::spawn(move || {
                run_stdin_writer(
                    stdin,
                    write_rx,
                    write_closed_clone,
                    writer_done_clone,
                    &adapter_owned,
                    pid,
                );
            })
        };

        let stderr_tail = Arc::new(Mutex::new(VecDeque::with_capacity(
            MAX_ACP_STDERR_TAIL_LINES,
        )));
        let stderr_done = Arc::new((Mutex::new(false), Condvar::new()));
        let has_stderr = stderr.is_some();
        let supervisor = Arc::new(Self {
            pid,
            adapter_id: adapter_id.to_string(),
            write_tx: Mutex::new(Some(write_tx)),
            write_closed,
            writer_done,
            writer_join: Mutex::new(Some(writer_handle)),
            child: Mutex::new(child),
            exit_cache: Mutex::new(None),
            pgid_cleaned: AtomicBool::new(false),
            closing: AtomicBool::new(false),
            watchdog_stop: Arc::new((Mutex::new(false), Condvar::new())),
            stderr_tail: Arc::clone(&stderr_tail),
            external_mcp_credentials: AtomicBool::new(false),
            stderr_done: Arc::clone(&stderr_done),
            stderr_join: Mutex::new(None),
            _job: job,
        });

        if let Some(stderr_pipe) = stderr {
            let adapter_owned = adapter_id.to_string();
            let handle = thread::spawn(move || {
                run_stderr_reader(stderr_pipe, adapter_owned, pid, stderr_tail, stderr_done);
            });
            *supervisor.stderr_join.lock() = Some(handle);
        } else if !has_stderr {
            *supervisor.stderr_done.0.lock() = true;
        }

        Ok((supervisor, stdout))
    }

    pub(crate) fn pid(&self) -> u32 {
        self.pid
    }

    pub(crate) fn adapter_id(&self) -> &str {
        &self.adapter_id
    }

    pub(crate) fn watchdog_stop_signal(&self) -> Arc<(Mutex<bool>, Condvar)> {
        Arc::clone(&self.watchdog_stop)
    }

    pub(crate) fn notify_watchdog_stop(&self) {
        let (lock, cvar) = &*self.watchdog_stop;
        *lock.lock() = true;
        cvar.notify_all();
    }

    pub(crate) fn is_closing(&self) -> bool {
        self.closing.load(Ordering::Acquire)
    }

    pub(crate) fn finish_stderr_and_summary(&self) -> String {
        self.finish_stderr();
        self.stderr_summary()
    }

    pub(crate) fn finish_stderr(&self) {
        if wait_done_signal(&self.stderr_done, STDERR_JOIN_TIMEOUT) {
            if let Some(handle) = self.stderr_join.lock().take()
                && handle.join().is_err()
            {
                lody_telemetry::tracing::warn!(
                    adapter_id = %self.adapter_id,
                    pid = self.pid,
                    "acp stderr reader thread panicked"
                );
            }
        } else {
            lody_telemetry::tracing::debug!(
                adapter_id = %self.adapter_id,
                pid = self.pid,
                "timed out waiting for acp stderr EOF; pipe may be inherited by descendant"
            );
        }
    }

    pub(super) fn protect_external_mcp_credentials(&self) {
        self.external_mcp_credentials.store(true, Ordering::Release);
    }

    pub(super) fn has_external_mcp_credentials(&self) -> bool {
        self.external_mcp_credentials.load(Ordering::Acquire)
    }

    pub(crate) fn stderr_summary(&self) -> String {
        let tail = self.stderr_tail.lock();
        if tail.is_empty() {
            return String::new();
        }
        if self.has_external_mcp_credentials() {
            return "[REDACTED]".to_owned();
        }
        tail.iter().cloned().collect::<Vec<_>>().join(" | ")
    }

    pub(crate) fn write_json(&self, payload: &Value) -> Result<(), AcpFailure> {
        let bytes = serialize_json_line(payload)?;
        self.write_serialized_with_sink(bytes, None)
    }

    pub(crate) fn write_serialized_with_sink(
        &self,
        bytes: Vec<u8>,
        on_error: Option<WriteErrorSink>,
    ) -> Result<(), AcpFailure> {
        if self.write_closed.load(Ordering::Acquire) {
            return Err(AcpFailure::TransportIo {
                operation: "acp_stdin_write".to_string(),
                detail: "acp stdin closed".to_string(),
            });
        }
        let guard = self.write_tx.lock();
        let Some(tx) = guard.as_ref() else {
            return Err(AcpFailure::TransportIo {
                operation: "acp_stdin_write".to_string(),
                detail: "acp stdin closed".to_string(),
            });
        };
        tx.try_send(WriteRequest { bytes, on_error })
            .map_err(|err| match err {
                mpsc::TrySendError::Full(_) => AcpFailure::TransportIo {
                    operation: "acp_stdin_write".to_string(),
                    detail: "acp stdin write queue full".to_string(),
                },
                mpsc::TrySendError::Disconnected(_) => AcpFailure::TransportIo {
                    operation: "acp_stdin_write".to_string(),
                    detail: "acp stdin closed".to_string(),
                },
            })
    }

    pub(crate) fn close_stdin(&self) {
        self.write_closed.store(true, Ordering::Release);
        drop(self.write_tx.lock().take());
    }

    /// Non-blocking single `try_wait()` poll with exit caching and one-shot PGID cleanup (A-05/A-12).
    /// Never holds `self.child` lock across sleeps or waits.
    pub(crate) fn poll_exit_status(&self) -> Option<Option<i32>> {
        if let Some(cached) = *self.exit_cache.lock() {
            return Some(cached);
        }
        let wait_res = self.child.lock().try_wait();
        if let Ok(Some(status)) = wait_res {
            let code = status.code();
            *self.exit_cache.lock() = Some(code);
            self.cleanup_pgid_once();
            return Some(code);
        }
        None
    }

    pub(crate) fn cleanup_pgid_once(&self) {
        if self.pgid_cleaned.swap(true, Ordering::SeqCst) {
            return;
        }
        #[cfg(unix)]
        send_pgid_signal(
            self.pid,
            rustix::process::Signal::TERM,
            "acp.cleanup_pgid_term",
        );
        #[cfg(windows)]
        if self.pid > 0 {
            let pid_str = self.pid.to_string();
            Command::new("taskkill")
                .args(["/PID", &pid_str, "/T"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .log_trace_if_err("acp.cleanup_taskkill_term");
        }
    }

    pub(crate) fn wait_exit_code(&self) -> Option<i32> {
        let steps = u64::try_from(EXIT_CODE_POLL_TIMEOUT.as_millis())
            .unwrap_or(134)
            .div_ceil(15)
            .max(1);
        for _ in 0..steps {
            if let Some(code) = self.poll_exit_status() {
                return code;
            }
            if self.closing.load(Ordering::Acquire) {
                break;
            }
            thread::sleep(Duration::from_millis(15));
        }
        self.poll_exit_status().flatten()
    }

    pub(crate) fn is_exited(&self) -> bool {
        self.poll_exit_status().is_some()
    }

    fn wait_until_exited(&self, timeout: Duration) -> bool {
        let steps = u64::try_from(timeout.as_millis())
            .unwrap_or(200)
            .div_ceil(15)
            .max(1);
        for _ in 0..steps {
            if self.poll_exit_status().is_some() {
                return true;
            }
            thread::sleep(Duration::from_millis(15));
        }
        self.poll_exit_status().is_some()
    }

    fn join_writer_bounded(&self, timeout: Duration) {
        if wait_done_signal(&self.writer_done, timeout)
            && let Some(handle) = self.writer_join.lock().take()
            && handle.join().is_err()
        {
            lody_telemetry::tracing::warn!(
                adapter_id = %self.adapter_id,
                pid = self.pid,
                "acp stdin writer thread panicked"
            );
        }
    }

    /// Graceful process-tree shutdown aligned with TS `acp-runner.ts`:
    /// 1. Optional V2 `session/close` (<= 5s)
    /// 2. Close write queue sender (never blocked on wedged `stdin`)
    /// 3. `SIGTERM` to process group (<= 3s) or Windows `taskkill /T`
    /// 4. `SIGKILL` to process group (<= 3s) or Windows `taskkill /T /F`
    pub(crate) fn graceful_shutdown(&self, v2_close: Option<V2SessionCloseHook<'_>>) {
        if let Some((close_fn, close_timeout)) = v2_close
            && !self.is_exited()
        {
            close_fn(close_timeout.min(V2_SESSION_CLOSE_TIMEOUT))
                .log_trace_if_err("acp.v2_session_close");
        }

        self.closing.store(true, Ordering::Release);
        self.notify_watchdog_stop();
        self.close_stdin();

        if self.wait_until_exited(Duration::from_millis(60)) {
            self.cleanup_pgid_once();
            self.join_writer_bounded(WRITER_JOIN_TIMEOUT);
            return;
        }
        terminate_child_tree_locked(&self.child, self.pid);
        self.pgid_cleaned.store(true, Ordering::SeqCst);
        let _cached = self.poll_exit_status().is_some();
        self.join_writer_bounded(WRITER_JOIN_TIMEOUT);
    }
}

impl Drop for ProcessSupervisor {
    fn drop(&mut self) {
        self.closing.store(true, Ordering::Release);
        self.notify_watchdog_stop();
        self.close_stdin();
        if self.poll_exit_status().is_none() {
            terminate_child_tree_locked(&self.child, self.pid);
            self.pgid_cleaned.store(true, Ordering::SeqCst);
            let _cached = self.poll_exit_status().is_some();
        } else {
            self.cleanup_pgid_once();
        }
        self.join_writer_bounded(WRITER_JOIN_TIMEOUT);
    }
}

fn wait_child_until_exited(child: &Mutex<Child>, timeout: Duration) -> bool {
    let steps = u64::try_from(timeout.as_millis())
        .unwrap_or(200)
        .div_ceil(15)
        .max(1);
    for _ in 0..steps {
        if matches!(child.lock().try_wait(), Ok(Some(_))) {
            return true;
        }
        thread::sleep(Duration::from_millis(15));
    }
    matches!(child.lock().try_wait(), Ok(Some(_)))
}

/// Signals the whole process group led by `pid` (spawned with its own PGID).
#[cfg(unix)]
pub(crate) fn send_pgid_signal(pid: u32, signal: rustix::process::Signal, event: &'static str) {
    if let Some(pgid) = pgid_of(pid) {
        rustix::process::kill_process_group(pgid, signal).log_trace_if_err(event);
    }
}

/// Returns true while any process in the group led by `pid` still exists.
#[cfg(unix)]
pub(crate) fn pgid_alive(pid: u32) -> bool {
    pgid_of(pid).is_some_and(|pgid| rustix::process::test_kill_process_group(pgid).is_ok())
}

#[cfg(unix)]
fn pgid_of(pid: u32) -> Option<rustix::process::Pid> {
    i32::try_from(pid)
        .ok()
        .and_then(rustix::process::Pid::from_raw)
}

fn terminate_child_tree_locked(child: &Mutex<Child>, pid: u32) {
    #[cfg(unix)]
    send_pgid_signal(pid, rustix::process::Signal::TERM, "acp.sigterm_pgid");

    #[cfg(windows)]
    if pid > 0 {
        let pid_str = pid.to_string();
        Command::new("taskkill")
            .args(["/PID", &pid_str, "/T"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .log_trace_if_err("acp.taskkill_term");
    }

    if wait_child_until_exited(child, GRACEFUL_TERM_TIMEOUT) {
        return;
    }

    #[cfg(unix)]
    send_pgid_signal(pid, rustix::process::Signal::KILL, "acp.sigkill_pgid");

    #[cfg(windows)]
    if pid > 0 {
        let pid_str = pid.to_string();
        Command::new("taskkill")
            .args(["/PID", &pid_str, "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .log_trace_if_err("acp.taskkill_force");
    }

    child.lock().kill().log_trace_if_err("acp.child_kill");
    if !wait_child_until_exited(child, FORCE_KILL_WAIT_TIMEOUT) {
        lody_telemetry::tracing::warn!(pid = pid, "acp child process did not exit after kill");
    }
}

pub(crate) fn cleanup_standalone_pgid(pid: u32) {
    #[cfg(unix)]
    send_pgid_signal(
        pid,
        rustix::process::Signal::TERM,
        "acp.standalone_pgid_term",
    );
    #[cfg(windows)]
    if pid > 0 {
        let pid_str = pid.to_string();
        Command::new("taskkill")
            .args(["/PID", &pid_str, "/T"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .log_trace_if_err("acp.standalone_taskkill_term");
    }
}

pub(crate) fn graceful_shutdown_standalone_child(child: Child, stdin: Option<ChildStdin>) {
    let pid = child.id();
    drop(stdin);
    let child_mutex = Mutex::new(child);
    if wait_child_until_exited(&child_mutex, Duration::from_millis(60)) {
        cleanup_standalone_pgid(pid);
        return;
    }
    terminate_child_tree_locked(&child_mutex, pid);
}

fn run_stdin_writer(
    mut stdin: ChildStdin,
    write_rx: mpsc::Receiver<WriteRequest>,
    write_closed: Arc<AtomicBool>,
    writer_done: Arc<(Mutex<bool>, Condvar)>,
    adapter_id: &str,
    pid: u32,
) {
    let _signal = SignalOnDrop(writer_done);
    let fail_remaining = |detail: &str| {
        for pending in write_rx.try_iter() {
            if let Some(sink) = pending.on_error {
                sink.notify(AcpFailure::TransportIo {
                    operation: "acp_stdin_write".to_string(),
                    detail: detail.to_string(),
                });
            }
        }
    };

    while let Ok(req) = write_rx.recv() {
        if write_closed.load(Ordering::Acquire) {
            if let Some(sink) = req.on_error {
                sink.notify(AcpFailure::TransportIo {
                    operation: "acp_stdin_write".to_string(),
                    detail: "acp stdin closed".to_string(),
                });
            }
            fail_remaining("acp stdin closed");
            break;
        }
        if let Err(err) = stdin.write_all(&req.bytes).and_then(|()| stdin.flush()) {
            let detail = err.to_string();
            lody_telemetry::tracing::debug!(
                adapter_id = %adapter_id,
                pid = pid,
                error = %detail,
                "acp stdin writer stopped on write error"
            );
            write_closed.store(true, Ordering::Release);
            if let Some(sink) = req.on_error {
                sink.notify(AcpFailure::TransportIo {
                    operation: "acp_stdin_write".to_string(),
                    detail: detail.clone(),
                });
            }
            fail_remaining(&detail);
            break;
        }
    }
    drop(stdin);
}

fn push_stderr_line(stderr_tail: &Mutex<VecDeque<String>>, line: String) {
    let mut tail = stderr_tail.lock();
    if tail.len() >= MAX_ACP_STDERR_TAIL_LINES {
        tail.pop_front();
    }
    tail.push_back(line);
}

fn run_stderr_reader(
    stderr: ChildStderr,
    adapter_id: String,
    pid: u32,
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
    stderr_done: Arc<(Mutex<bool>, Condvar)>,
) {
    let _signal = SignalOnDrop(stderr_done);
    let mut reader = BufReader::new(stderr);
    loop {
        match read_bounded_line(&mut reader, MAX_ACP_STDERR_LINE_BYTES) {
            Ok(BoundedLine::Line(bytes)) => {
                let raw_line = String::from_utf8_lossy(&bytes);
                let line = truncate_stderr_line(&raw_line);
                if line.is_empty() {
                    continue;
                }
                push_stderr_line(&stderr_tail, line.clone());
                if is_acp_stderr_error_line(&line) {
                    lody_telemetry::tracing::warn!(
                        adapter_id = %adapter_id,
                        pid = pid,
                        stderr_bytes = line.len(),
                        "acp process stderr error"
                    );
                } else {
                    lody_telemetry::tracing::debug!(
                        adapter_id = %adapter_id,
                        pid = pid,
                        stderr_bytes = line.len(),
                        "acp process stderr"
                    );
                }
            }
            Ok(BoundedLine::Oversized) => {
                lody_telemetry::tracing::debug!(
                    adapter_id = %adapter_id,
                    pid = pid,
                    "discarded oversized acp stderr line"
                );
            }
            Ok(BoundedLine::Eof) | Err(_) => break,
        }
    }
}

/// Sorbet's stdio connector spawns a shared background `acp-service` daemon via Node `detached: true`
/// (which on Windows does not break away from a kill-on-close Job Object). Skip Job assignment for
/// `sorbet` so closing one session connector does not kill the shared daemon serving other sessions.
#[cfg(any(windows, test))]
fn should_assign_kill_on_close_job(adapter_id: &str) -> bool {
    !adapter_id.eq_ignore_ascii_case("sorbet")
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    use super::*;
    #[cfg(unix)]
    use std::io::BufRead;

    #[cfg(unix)]
    fn is_pid_alive(pid: u32) -> bool {
        Command::new("/bin/kill")
            .args(["-0", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|st| st.success())
    }

    #[cfg(unix)]
    fn wait_pid_dead(pid: u32) -> bool {
        for _ in 0..100 {
            if !is_pid_alive(pid) {
                return true;
            }
            thread::sleep(Duration::from_millis(20));
        }
        !is_pid_alive(pid)
    }

    #[cfg(unix)]
    #[test]
    fn graceful_shutdown_terminates_process_group_grandchild_on_unix() {
        let (supervisor, stdout) = ProcessSupervisor::spawn(
            Path::new("/bin/sh"),
            &["-c".to_string(), "sleep 30 & echo $!; wait".to_string()],
            None,
            &BTreeMap::new(),
            "test-pgid-term",
        )
        .expect("spawn shell with grandchild");

        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        reader.read_line(&mut line).expect("read grandchild pid");
        let grandchild_pid: u32 = line.trim().parse().expect("parse grandchild pid");
        assert!(
            is_pid_alive(grandchild_pid),
            "grandchild must be alive before shutdown"
        );

        supervisor.graceful_shutdown(None);
        assert!(
            wait_pid_dead(grandchild_pid),
            "grandchild pid {grandchild_pid} survived process-group TERM/KILL"
        );
    }

    #[cfg(unix)]
    #[test]
    fn send_pgid_signal_kill_terminates_term_ignoring_grandchild_on_unix() {
        let (supervisor, stdout) = ProcessSupervisor::spawn(
            Path::new("/bin/sh"),
            &[
                "-c".to_string(),
                "trap '' TERM; (trap '' TERM; exec sleep 30) & echo $!; wait".to_string(),
            ],
            None,
            &BTreeMap::new(),
            "test-pgid-kill",
        )
        .expect("spawn term-ignoring shell with grandchild");

        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        reader.read_line(&mut line).expect("read grandchild pid");
        let grandchild_pid: u32 = line.trim().parse().expect("parse grandchild pid");
        assert!(
            is_pid_alive(grandchild_pid),
            "grandchild must be alive before KILL"
        );

        send_pgid_signal(
            supervisor.pid,
            rustix::process::Signal::KILL,
            "test.sigkill_pgid",
        );
        assert!(wait_child_until_exited(
            &supervisor.child,
            FORCE_KILL_WAIT_TIMEOUT
        ));
        assert!(
            wait_pid_dead(grandchild_pid),
            "grandchild pid {grandchild_pid} survived process-group KILL"
        );
    }

    #[cfg(unix)]
    #[test]
    #[allow(clippy::disallowed_methods)]
    fn wait_exit_code_does_not_block_shutdown_and_drop_cleans_group_with_exit_cache() {
        // A-01: wait_exit_code must poll try_wait() without holding child lock across blocking wait().
        let (sup_block, _stdout) = ProcessSupervisor::spawn(
            Path::new("/bin/sh"),
            &["-c".to_string(), "sleep 30".to_string()],
            None,
            &BTreeMap::new(),
            "test-wait-exit-nonblocking",
        )
        .expect("spawn sleeping child");
        let sup_wait = Arc::clone(&sup_block);
        let waiter = thread::spawn(move || sup_wait.wait_exit_code());
        thread::sleep(Duration::from_millis(40));
        let started = std::time::Instant::now();
        sup_block.graceful_shutdown(None);
        assert!(started.elapsed() < Duration::from_secs(2));
        drop(waiter.join());

        // A-05: normal leader exit cleans up orphaned same-group descendant via PGID signal.
        let (sup_orphan, stdout_orphan) = ProcessSupervisor::spawn(
            Path::new("/bin/sh"),
            &[
                "-c".to_string(),
                "sleep 30 </dev/null >/dev/null 2>&1 & echo $!; exit 0".to_string(),
            ],
            None,
            &BTreeMap::new(),
            "test-leader-exit-cleans-pgid",
        )
        .expect("spawn leader that exits leaving orphan");
        let mut reader = BufReader::new(stdout_orphan);
        let mut line = String::new();
        reader.read_line(&mut line).expect("read orphan pid");
        let orphan_pid: u32 = line.trim().parse().expect("parse orphan pid");
        let code = sup_orphan.wait_exit_code();
        assert_eq!(code, Some(0));
        assert!(
            wait_pid_dead(orphan_pid),
            "A-05: orphan pid {orphan_pid} survived normal leader exit"
        );
        // A-12: exit cache & pgid_cleaned must already be populated so Drop will not re-signal a reused PID.
        assert!(sup_orphan.exit_cache.lock().is_some());
        assert!(sup_orphan.pgid_cleaned.load(Ordering::SeqCst));

        // A-05: Drop terminates live process group when graceful_shutdown was not called.
        let (sup_drop, stdout_drop) = ProcessSupervisor::spawn(
            Path::new("/bin/sh"),
            &["-c".to_string(), "sleep 30 & echo $!; wait".to_string()],
            None,
            &BTreeMap::new(),
            "test-drop-cleanup",
        )
        .expect("spawn child for drop test");
        let mut reader_drop = BufReader::new(stdout_drop);
        let mut line_drop = String::new();
        reader_drop
            .read_line(&mut line_drop)
            .expect("read drop grandchild pid");
        let drop_grandchild: u32 = line_drop.trim().parse().expect("parse drop grandchild pid");
        assert!(is_pid_alive(drop_grandchild));
        drop(sup_drop);
        assert!(
            wait_pid_dead(drop_grandchild),
            "A-05: Drop leaked grandchild pid {drop_grandchild}"
        );
    }

    #[cfg(unix)]
    #[test]
    #[allow(clippy::disallowed_methods)]
    fn finish_stderr_and_summary_returns_bounded_when_detached_grandchild_holds_stderr() {
        let (sup, stdout) = ProcessSupervisor::spawn(
            Path::new("node"),
            &[
                "-e".to_string(),
                r#"
const { spawn } = require("node:child_process");
const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
  detached: true,
  stdio: ["ignore", "ignore", process.stderr],
});
child.unref();
process.stderr.write("leader stderr line\n");
process.stdout.write(String(child.pid) + "\n");
process.exit(0);
"#
                .to_string(),
            ],
            None,
            &BTreeMap::new(),
            "test-bounded-stderr",
        )
        .expect("spawn node with detached stderr holder");

        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        reader.read_line(&mut line).expect("read detached pid");
        let detached_pid: u32 = line.trim().parse().expect("parse detached pid");

        let started = std::time::Instant::now();
        let summary = sup.finish_stderr_and_summary();
        let elapsed = started.elapsed();

        drop(
            Command::new("/bin/kill")
                .args(["-KILL", &detached_pid.to_string()])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status(),
        );

        assert!(
            elapsed < Duration::from_secs(2),
            "A-03: finish_stderr_and_summary hung ({elapsed:?})"
        );
        assert!(
            summary.contains("leader stderr line"),
            "expected stderr line before timeout, got: {summary:?}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn spawn_clears_inherited_parent_env_when_path_is_supplied() {
        let mut env = BTreeMap::new();
        env.insert("PATH".to_string(), "/usr/bin:/bin".to_string());
        env.insert("LODY_EXPLICIT_VAR".to_string(), "isolated-ok".to_string());

        let (sup, stdout) = ProcessSupervisor::spawn(
            Path::new("/bin/sh"),
            &[
                "-c".to_string(),
                r#"printf '{"hasHome":%s,"explicit":"%s"}\n' "${HOME:+true}" "${LODY_EXPLICIT_VAR:-missing}""#
                    .to_string(),
            ],
            None,
            &env,
            "test-env-clear",
        )
        .expect("spawn sh with explicit PATH");

        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        reader.read_line(&mut line).expect("read child env report");
        sup.graceful_shutdown(None);

        assert_eq!(line.trim(), r#"{"hasHome":,"explicit":"isolated-ok"}"#);
    }

    #[test]
    fn sorbet_connector_skips_kill_on_close_job_so_shared_daemon_survives_session_exit() {
        assert!(!super::should_assign_kill_on_close_job("sorbet"));
        assert!(!super::should_assign_kill_on_close_job("Sorbet"));
        assert!(super::should_assign_kill_on_close_job("claude"));
        assert!(super::should_assign_kill_on_close_job("codex"));
        assert!(super::should_assign_kill_on_close_job("custom"));
    }
}
