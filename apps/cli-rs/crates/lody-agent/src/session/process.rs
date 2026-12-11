//! Process spawning, stderr ring-buffer draining, and graceful tree shutdown.

use lody_ports::AcpFailure;
use lody_telemetry::{ResultObserveExt as _, acp_span};
use parking_lot::Mutex;
use serde_json::Value;
use std::collections::{BTreeMap, VecDeque};
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

const MAX_ACP_STDERR_TAIL_LINES: usize = 16;
const MAX_ACP_STDERR_LINE_CHARS: usize = 512;

pub const V2_SESSION_CLOSE_TIMEOUT: Duration = Duration::from_secs(5);
pub const GRACEFUL_TERM_TIMEOUT: Duration = Duration::from_secs(3);
pub const FORCE_KILL_WAIT_TIMEOUT: Duration = Duration::from_secs(3);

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

pub(crate) struct ProcessSupervisor {
    pid: u32,
    adapter_id: String,
    stdin: Mutex<Option<ChildStdin>>,
    child: Mutex<Child>,
    stderr_tail: Mutex<VecDeque<String>>,
    stderr_join: Mutex<Option<JoinHandle<()>>>,
}

pub(crate) type V2SessionCloseHook<'a> = (&'a dyn Fn(Duration) -> Result<(), AcpFailure>, Duration);

impl ProcessSupervisor {
    pub(crate) fn spawn(
        command: &Path,
        args: &[String],
        cwd: Option<&Path>,
        env: &BTreeMap<String, String>,
        adapter_id: &str,
    ) -> Result<(Arc<Self>, ChildStdout), AcpFailure> {
        let _span = acp_span("spawn_process", adapter_id).entered();
        let mut cmd = Command::new(command);
        cmd.args(args)
            .envs(env)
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
            }
        })?;

        let pid = child.id();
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

        let supervisor = Arc::new(Self {
            pid,
            adapter_id: adapter_id.to_string(),
            stdin: Mutex::new(Some(stdin)),
            child: Mutex::new(child),
            stderr_tail: Mutex::new(VecDeque::with_capacity(MAX_ACP_STDERR_TAIL_LINES)),
            stderr_join: Mutex::new(None),
        });

        if let Some(stderr_pipe) = stderr {
            let sup = Arc::clone(&supervisor);
            let handle = thread::spawn(move || run_stderr_reader(stderr_pipe, sup));
            *supervisor.stderr_join.lock() = Some(handle);
        }

        Ok((supervisor, stdout))
    }

    pub(crate) fn pid(&self) -> u32 {
        self.pid
    }

    pub(crate) fn adapter_id(&self) -> &str {
        &self.adapter_id
    }

    pub(crate) fn record_stderr_line(&self, line: String) {
        let mut tail = self.stderr_tail.lock();
        if tail.len() >= MAX_ACP_STDERR_TAIL_LINES {
            tail.pop_front();
        }
        tail.push_back(line);
    }

    pub(crate) fn finish_stderr_and_summary(&self) -> String {
        if let Some(handle) = self.stderr_join.lock().take()
            && handle.join().is_err()
        {
            lody_telemetry::tracing::warn!(
                adapter_id = %self.adapter_id,
                pid = self.pid,
                "acp stderr reader thread panicked"
            );
        }
        self.stderr_summary()
    }

    pub(crate) fn stderr_summary(&self) -> String {
        let tail = self.stderr_tail.lock();
        if tail.is_empty() {
            return String::new();
        }
        tail.iter().cloned().collect::<Vec<_>>().join(" | ")
    }

    pub(crate) fn write_json(&self, payload: &Value) -> Result<(), AcpFailure> {
        let mut guard = self.stdin.lock();
        let Some(stdin) = guard.as_mut() else {
            return Err(AcpFailure::TransportIo {
                operation: "acp_stdin_write".to_string(),
                detail: "acp stdin closed".to_string(),
            });
        };
        let encoded = serde_json::to_string(payload).map_err(|e| AcpFailure::TransportIo {
            operation: "jsonrpc_serialize".to_string(),
            detail: e.to_string(),
        })?;
        writeln!(stdin, "{encoded}")
            .and_then(|()| stdin.flush())
            .map_err(|e| AcpFailure::TransportIo {
                operation: "acp_stdin_write".to_string(),
                detail: e.to_string(),
            })
    }

    pub(crate) fn close_stdin(&self) {
        drop(self.stdin.lock().take());
    }

    pub(crate) fn wait_exit_code(&self) -> Option<i32> {
        self.child.lock().wait().ok().and_then(|s| s.code())
    }

    pub(crate) fn is_exited(&self) -> bool {
        matches!(self.child.lock().try_wait(), Ok(Some(_)))
    }

    fn wait_until_exited(&self, timeout: Duration) -> bool {
        wait_child_until_exited(&self.child, timeout)
    }

    /// Graceful process-tree shutdown aligned with TS `acp-runner.ts`:
    /// 1. Optional V2 `session/close` (<= 5s)
    /// 2. Close `stdin` (EOF)
    /// 3. `SIGTERM` to process group (<= 3s) or Windows `taskkill /T`
    /// 4. `SIGKILL` to process group (<= 3s) or Windows `taskkill /T /F`
    pub(crate) fn graceful_shutdown(&self, v2_close: Option<V2SessionCloseHook<'_>>) {
        if let Some((close_fn, close_timeout)) = v2_close
            && !self.is_exited()
        {
            close_fn(close_timeout.min(V2_SESSION_CLOSE_TIMEOUT))
                .log_trace_if_err("acp.v2_session_close");
        }

        self.close_stdin();

        if self.wait_until_exited(Duration::from_millis(60)) {
            return;
        }
        terminate_child_tree_locked(&self.child, self.pid);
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

#[cfg(unix)]
fn send_pgid_signal(pid: u32, signal: &str, event: &'static str) {
    if pid == 0 {
        return;
    }
    let neg_pgid = format!("-{pid}");
    // Pass `--` before the negative PGID so procps-ng >= 4 treats `-<pgid>` as a PGID, not flags.
    Command::new("/bin/kill")
        .args([signal, "--", &neg_pgid])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .log_trace_if_err(event);
}

fn terminate_child_tree_locked(child: &Mutex<Child>, pid: u32) {
    #[cfg(unix)]
    send_pgid_signal(pid, "-TERM", "acp.sigterm_pgid");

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
    send_pgid_signal(pid, "-KILL", "acp.sigkill_pgid");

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

pub(crate) fn graceful_shutdown_standalone_child(child: Child, stdin: Option<ChildStdin>) {
    let pid = child.id();
    drop(stdin);
    let child_mutex = Mutex::new(child);
    if wait_child_until_exited(&child_mutex, Duration::from_millis(60)) {
        return;
    }
    terminate_child_tree_locked(&child_mutex, pid);
}

fn run_stderr_reader(stderr: ChildStderr, supervisor: Arc<ProcessSupervisor>) {
    let reader = BufReader::new(stderr);
    for line_res in reader.lines() {
        let Ok(raw_line) = line_res else {
            break;
        };
        let line = truncate_stderr_line(&raw_line);
        if line.is_empty() {
            continue;
        }
        supervisor.record_stderr_line(line.clone());
        if is_acp_stderr_error_line(&line) {
            lody_telemetry::tracing::warn!(
                adapter_id = %supervisor.adapter_id,
                pid = supervisor.pid,
                stderr = %line,
                "acp process stderr error"
            );
        } else {
            lody_telemetry::tracing::debug!(
                adapter_id = %supervisor.adapter_id,
                pid = supervisor.pid,
                stderr = %line,
                "acp process stderr"
            );
        }
    }
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    use super::*;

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

        send_pgid_signal(supervisor.pid, "-KILL", "test.sigkill_pgid");
        assert!(wait_child_until_exited(
            &supervisor.child,
            FORCE_KILL_WAIT_TIMEOUT
        ));
        assert!(
            wait_pid_dead(grandchild_pid),
            "grandchild pid {grandchild_pid} survived process-group KILL"
        );
    }
}
