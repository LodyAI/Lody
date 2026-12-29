//! Session-scoped ACP V1 client terminal execution (`terminal/*`).
//!
//! Aligns with TS `ShellTerminalManager` and `AgentClient`:
//! - Enforces active V1 session scope and credential/authority env isolation.
//! - Preserves structured `(command, args)` argv, with the narrow unsplit
//!   command-line `sh -c` (`cmd.exe /c` on Windows) fallback only when `args`
//!   is empty, `command` contains whitespace, and no regular file exists at
//!   that path.
//! - Retains bounded tail output up to `outputByteLimit` (default 1 MiB) on
//!   UTF-8 continuation boundaries.
//! - Records direct child exit status immediately and drains stdio up to
//!   100 ms so background descendants holding inherited pipes neither hang
//!   `terminal/wait_for_exit` nor get killed by post-exit `kill`/`release`.

use super::rpc::{JSONRPC_INVALID_PARAMS_CODE, RpcId};
use crate::launch::env_pipeline::with_loopback_no_proxy;
use lody_telemetry::ResultObserveExt as _;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, mpsc};
use std::thread;
use std::time::Duration;

const DEFAULT_TERMINAL_OUTPUT_BYTE_LIMIT: usize = 1024 * 1024;
const MAX_TERMINAL_OUTPUT_BYTE_LIMIT: usize = 16 * 1024 * 1024;
const TERMINAL_EXIT_DRAIN_MS: u64 = 100;
const TERMINAL_KILL_WAIT_MS: u64 = 500;
const JSONRPC_REQUEST_CANCELLED_CODE: i64 = -32800;
const JSONRPC_INTERNAL_ERROR_CODE: i64 = -32603;

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TerminalExitStatus {
    pub exit_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signal: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TerminalOutputResult {
    pub output: String,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_status: Option<TerminalExitStatus>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TerminalRpcError {
    pub code: i64,
    pub message: String,
    pub data: Option<Value>,
}

impl TerminalRpcError {
    pub(crate) fn invalid_params(message: impl Into<String>) -> Self {
        Self {
            code: JSONRPC_INVALID_PARAMS_CODE,
            message: message.into(),
            data: None,
        }
    }

    pub(crate) fn invalid_params_with_details(message: impl Into<String>) -> Self {
        let msg = message.into();
        Self {
            code: JSONRPC_INVALID_PARAMS_CODE,
            data: Some(json!({ "details": msg })),
            message: msg,
        }
    }

    pub(crate) fn cancelled() -> Self {
        Self {
            code: JSONRPC_REQUEST_CANCELLED_CODE,
            message: "Request cancelled".to_string(),
            data: None,
        }
    }

    pub(crate) fn internal(message: impl Into<String>) -> Self {
        Self {
            code: JSONRPC_INTERNAL_ERROR_CODE,
            message: message.into(),
            data: None,
        }
    }
}

/// Completion callback for one `terminal/wait_for_exit` request; invoked exactly once,
/// never while the terminal entry lock is held.
pub(crate) type TerminalWaitReply =
    Box<dyn FnOnce(Result<TerminalExitStatus, TerminalRpcError>) + Send>;

struct WaiterHandle {
    rpc_id: RpcId,
    reply: TerminalWaitReply,
}

struct TerminalEntry {
    pid: u32,
    output: Vec<u8>,
    output_byte_limit: usize,
    truncated: bool,
    exit_status: Option<TerminalExitStatus>,
    exit_complete: bool,
    released: bool,
    open_pipes: u8,
    drain_wake: Option<mpsc::Sender<()>>,
    waiters: Vec<WaiterHandle>,
}

struct TerminalRegistry {
    disposed: bool,
    terminals: HashMap<String, Arc<parking_lot::Mutex<TerminalEntry>>>,
}

/// Manages session-scoped ACP V1 client terminals (`terminal/*`).
pub(crate) struct AcpTerminalManager {
    session_workdir: PathBuf,
    session_env: BTreeMap<String, String>,
    next_seq: AtomicU64,
    registry: parking_lot::Mutex<TerminalRegistry>,
    #[cfg_attr(not(windows), allow(dead_code))]
    job: Option<lody_win_pipe_acl::JobObject>,
}

impl AcpTerminalManager {
    pub(crate) fn new(session_workdir: PathBuf, session_env: BTreeMap<String, String>) -> Self {
        #[cfg(windows)]
        let job = match lody_win_pipe_acl::JobObject::new_kill_on_close() {
            Ok(job) => Some(job),
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    error = %err,
                    "failed to create Windows Job Object for ACP terminal manager"
                );
                None
            }
        };
        #[cfg(not(windows))]
        let job: Option<lody_win_pipe_acl::JobObject> = None;

        Self {
            session_workdir,
            session_env,
            next_seq: AtomicU64::new(1),
            registry: parking_lot::Mutex::new(TerminalRegistry {
                disposed: false,
                terminals: HashMap::new(),
            }),
            job,
        }
    }

    pub(crate) fn create(&self, params: &Value) -> Result<String, TerminalRpcError> {
        let command = params
            .get("command")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                TerminalRpcError::invalid_params("Missing or invalid terminal command")
            })?;

        let args = parse_string_args(params.get("args"))?;
        let requested_cwd = parse_optional_string(params.get("cwd"), "cwd")?;
        let env_overrides = parse_env_overrides(params.get("env"))?;
        let output_byte_limit = parse_output_byte_limit(params.get("outputByteLimit"))?;

        let workdir = resolve_terminal_workdir(&self.session_workdir, requested_cwd.as_deref());
        if !workdir.is_dir() {
            return Err(TerminalRpcError::invalid_params_with_details(format!(
                "Terminal working directory does not exist: {}",
                workdir.display()
            )));
        }

        if self.registry.lock().disposed {
            return Err(TerminalRpcError::invalid_params(
                "ACP session is closing or closed",
            ));
        }

        let (target_cmd, target_args) = resolve_terminal_spawn_target(command, &args, &workdir);
        let spawn_program = resolve_relative_program_against_workdir(&target_cmd, &workdir);
        let child_env = build_terminal_env(&self.session_env, &env_overrides);

        let mut cmd = Command::new(&spawn_program);
        cmd.args(&target_args)
            .current_dir(&workdir)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        for blocked in lody_ports::CHILD_CREDENTIAL_ENV_BLOCKLIST {
            cmd.env_remove(blocked);
        }
        if is_non_owner_session_env(&self.session_env) {
            for blocked in NON_OWNER_ONLY_CREDENTIAL_ENV_BLOCKLIST {
                cmd.env_remove(blocked);
            }
        }
        cmd.envs(&child_env);

        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }

        let mut child = cmd.spawn().map_err(|e| map_spawn_error(&e, &target_cmd))?;
        let pid = child.id();

        #[cfg(windows)]
        if let Some(ref job) = self.job
            && let Err(err) = job.assign_child(&child)
        {
            lody_telemetry::tracing::warn!(
                pid,
                error = %err,
                "failed to assign ACP terminal child to Windows Job Object"
            );
        }

        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let initial_pipes = u8::from(stdout.is_some()) + u8::from(stderr.is_some());

        let entry = Arc::new(parking_lot::Mutex::new(TerminalEntry {
            pid,
            output: Vec::new(),
            output_byte_limit,
            truncated: false,
            exit_status: None,
            exit_complete: false,
            released: false,
            open_pipes: initial_pipes,
            drain_wake: None,
            waiters: Vec::new(),
        }));

        let seq = self.next_seq.fetch_add(1, Ordering::SeqCst);
        let terminal_id = format!("term-{}-{seq}", std::process::id());

        {
            let mut reg = self.registry.lock();
            if reg.disposed {
                drop(reg);
                drop(stdout);
                drop(stderr);
                terminate_pid_tree(pid);
                drop(child.wait());
                return Err(TerminalRpcError::invalid_params(
                    "ACP session is closing or closed",
                ));
            }
            reg.terminals
                .insert(terminal_id.clone(), Arc::clone(&entry));
        }

        if let Some(out) = stdout {
            let entry_clone = Arc::clone(&entry);
            thread::spawn(move || drain_pipe(out, entry_clone));
        }
        if let Some(err) = stderr {
            let entry_clone = Arc::clone(&entry);
            thread::spawn(move || drain_pipe(err, entry_clone));
        }
        let entry_waiter = Arc::clone(&entry);
        thread::spawn(move || wait_for_child(child, entry_waiter));

        Ok(terminal_id)
    }

    pub(crate) fn output(&self, params: &Value) -> Result<TerminalOutputResult, TerminalRpcError> {
        let terminal_id = parse_terminal_id(params)?;
        let entry = self.get_terminal(terminal_id)?;
        let guard = entry.lock();
        Ok(TerminalOutputResult {
            output: String::from_utf8_lossy(&guard.output).into_owned(),
            truncated: guard.truncated,
            exit_status: guard.exit_status.clone(),
        })
    }

    pub(crate) fn register_wait_for_exit(
        &self,
        params: &Value,
        rpc_id: RpcId,
        reply: TerminalWaitReply,
    ) -> Result<(), TerminalRpcError> {
        let terminal_id = parse_terminal_id(params)?;
        let entry = self.get_terminal(terminal_id)?;
        let mut guard = entry.lock();
        if guard.exit_complete {
            let status = guard.exit_status.clone().unwrap_or_default();
            drop(guard);
            reply(Ok(status));
            return Ok(());
        }
        guard.waiters.push(WaiterHandle { rpc_id, reply });
        Ok(())
    }

    pub(crate) fn cancel_wait_request(&self, rpc_id: &RpcId) {
        let entries: Vec<Arc<parking_lot::Mutex<TerminalEntry>>> =
            self.registry.lock().terminals.values().cloned().collect();
        for entry_arc in entries {
            let mut cancelled = Vec::new();
            {
                let mut guard = entry_arc.lock();
                let mut kept = Vec::with_capacity(guard.waiters.len());
                for waiter in guard.waiters.drain(..) {
                    if &waiter.rpc_id == rpc_id {
                        cancelled.push(waiter);
                    } else {
                        kept.push(waiter);
                    }
                }
                guard.waiters = kept;
            }
            for waiter in cancelled {
                (waiter.reply)(Err(TerminalRpcError::cancelled()));
            }
        }
    }

    pub(crate) fn prepare_kill(&self, params: &Value) -> Result<Option<u32>, TerminalRpcError> {
        let terminal_id = parse_terminal_id(params)?;
        let entry = self.get_terminal(terminal_id)?;
        let guard = entry.lock();
        if guard.exit_status.is_none() && !guard.released {
            Ok(Some(guard.pid))
        } else {
            Ok(None)
        }
    }

    pub(crate) fn prepare_release(&self, params: &Value) -> Result<Option<u32>, TerminalRpcError> {
        let terminal_id = parse_terminal_id(params)?;
        let entry = self
            .registry
            .lock()
            .terminals
            .remove(terminal_id)
            .ok_or_else(|| {
                TerminalRpcError::invalid_params(format!(
                    "Terminal {terminal_id} not found or already released"
                ))
            })?;
        Ok(release_entry(&entry))
    }

    pub(crate) fn dispose_all(&self) {
        let entries: Vec<Arc<parking_lot::Mutex<TerminalEntry>>> = {
            let mut reg = self.registry.lock();
            reg.disposed = true;
            reg.terminals.drain().map(|(_, entry)| entry).collect()
        };
        let mut active_pids = Vec::new();
        for entry in entries {
            if let Some(pid) = release_entry(&entry) {
                active_pids.push(pid);
            }
        }
        for pid in active_pids {
            terminate_pid_tree(pid);
        }
    }

    fn get_terminal(
        &self,
        terminal_id: &str,
    ) -> Result<Arc<parking_lot::Mutex<TerminalEntry>>, TerminalRpcError> {
        self.registry
            .lock()
            .terminals
            .get(terminal_id)
            .cloned()
            .ok_or_else(|| {
                TerminalRpcError::invalid_params(format!(
                    "Terminal {terminal_id} not found or already released"
                ))
            })
    }
}

fn release_entry(entry_arc: &parking_lot::Mutex<TerminalEntry>) -> Option<u32> {
    let (active_pid, waiters, status) = {
        let mut guard = entry_arc.lock();
        let active_pid = guard.exit_status.is_none().then_some(guard.pid);
        guard.released = true;
        guard.output.clear();
        guard.output.shrink_to_fit();
        if guard.exit_status.is_none() {
            guard.exit_status = Some(TerminalExitStatus {
                exit_code: None,
                signal: Some("SIGTERM".to_string()),
            });
        }
        guard.exit_complete = true;
        if let Some(tx) = guard.drain_wake.take() {
            tx.send(()).log_trace_if_err("acp.terminal_release_wake");
        }
        let waiters = std::mem::take(&mut guard.waiters);
        let status = guard.exit_status.clone().unwrap_or_default();
        (active_pid, waiters, status)
    };
    for waiter in waiters {
        (waiter.reply)(Ok(status.clone()));
    }
    active_pid
}

fn drain_pipe<R: Read>(mut reader: R, entry_arc: Arc<parking_lot::Mutex<TerminalEntry>>) {
    let mut buf = [0u8; 8192];
    loop {
        match reader.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let mut guard = entry_arc.lock();
                if !guard.released {
                    let limit = guard.output_byte_limit;
                    let mut truncated = guard.truncated;
                    append_bounded_output(&mut guard.output, &mut truncated, limit, &buf[..n]);
                    guard.truncated = truncated;
                }
            }
        }
    }

    let waiters_to_wake = {
        let mut guard = entry_arc.lock();
        guard.open_pipes = guard.open_pipes.saturating_sub(1);
        if guard.open_pipes == 0 {
            if let Some(tx) = guard.drain_wake.take() {
                tx.send(()).log_trace_if_err("acp.terminal_pipe_eof_wake");
            }
            if guard.exit_status.is_some() {
                guard.exit_complete = true;
                let waiters = std::mem::take(&mut guard.waiters);
                let status = guard.exit_status.clone().unwrap_or_default();
                Some((waiters, status))
            } else {
                None
            }
        } else {
            None
        }
    };

    if let Some((waiters, status)) = waiters_to_wake {
        for waiter in waiters {
            (waiter.reply)(Ok(status.clone()));
        }
    }
}

fn wait_for_child(mut child: Child, entry_arc: Arc<parking_lot::Mutex<TerminalEntry>>) {
    let status = match child.wait() {
        Ok(exit) => exit_status_from_os(&exit),
        Err(_) => TerminalExitStatus {
            exit_code: None,
            signal: None,
        },
    };

    let drain_rx = {
        let mut guard = entry_arc.lock();
        if guard.exit_status.is_none() {
            guard.exit_status = Some(status);
        }
        if guard.released || guard.open_pipes == 0 {
            guard.exit_complete = true;
            let waiters = std::mem::take(&mut guard.waiters);
            let final_status = guard.exit_status.clone().unwrap_or_default();
            drop(guard);
            for waiter in waiters {
                (waiter.reply)(Ok(final_status.clone()));
            }
            return;
        }
        let (tx, rx) = mpsc::channel();
        guard.drain_wake = Some(tx);
        rx
    };

    if drain_rx
        .recv_timeout(Duration::from_millis(TERMINAL_EXIT_DRAIN_MS))
        .is_err()
    {
        // Drain budget elapsed or sender dropped; finalize exit with collected output.
    }

    let (waiters, final_status) = {
        let mut guard = entry_arc.lock();
        guard.drain_wake = None;
        guard.exit_complete = true;
        let waiters = std::mem::take(&mut guard.waiters);
        let final_status = guard.exit_status.clone().unwrap_or_default();
        (waiters, final_status)
    };
    for waiter in waiters {
        (waiter.reply)(Ok(final_status.clone()));
    }
}

fn exit_status_from_os(status: &ExitStatus) -> TerminalExitStatus {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(sig) = status.signal() {
            return TerminalExitStatus {
                exit_code: None,
                signal: Some(unix_signal_name(sig)),
            };
        }
    }
    TerminalExitStatus {
        exit_code: status.code(),
        signal: None,
    }
}

#[cfg(unix)]
fn unix_signal_name(sig: i32) -> String {
    match sig {
        1 => "SIGHUP".to_string(),
        2 => "SIGINT".to_string(),
        3 => "SIGQUIT".to_string(),
        6 => "SIGABRT".to_string(),
        9 => "SIGKILL".to_string(),
        11 => "SIGSEGV".to_string(),
        13 => "SIGPIPE".to_string(),
        14 => "SIGALRM".to_string(),
        15 => "SIGTERM".to_string(),
        other => format!("SIG{other}"),
    }
}

pub(crate) fn terminate_pid_tree(pid: u32) {
    if pid == 0 {
        return;
    }

    #[cfg(unix)]
    {
        use super::process::{pgid_alive, send_pgid_signal};
        use rustix::process::Signal;
        send_pgid_signal(pid, Signal::TERM, "acp.terminal_sigterm_pgid");
        let steps = TERMINAL_KILL_WAIT_MS.div_ceil(15).max(1);
        for _ in 0..steps {
            if !pgid_alive(pid) {
                return;
            }
            thread::sleep(Duration::from_millis(15));
        }
        send_pgid_signal(pid, Signal::KILL, "acp.terminal_sigkill_pgid");
    }

    #[cfg(windows)]
    {
        let pid_str = pid.to_string();
        Command::new("taskkill")
            .args(["/PID", &pid_str, "/T"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .log_trace_if_err("acp.terminal_taskkill_term");

        if lody_win_pipe_acl::wait_for_process_exit(
            pid,
            Duration::from_millis(TERMINAL_KILL_WAIT_MS),
        ) {
            return;
        }

        Command::new("taskkill")
            .args(["/PID", &pid_str, "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .log_trace_if_err("acp.terminal_taskkill_force");
    }
}

fn map_spawn_error(err: &std::io::Error, command: &str) -> TerminalRpcError {
    match err.kind() {
        std::io::ErrorKind::NotFound => TerminalRpcError::invalid_params_with_details(format!(
            "Terminal command not found: {command}"
        )),
        std::io::ErrorKind::PermissionDenied => TerminalRpcError::invalid_params_with_details(
            format!("Terminal command is not executable: {command}"),
        ),
        _ => TerminalRpcError::internal(format!("Failed to spawn terminal '{command}': {err}")),
    }
}

fn parse_terminal_id(params: &Value) -> Result<&str, TerminalRpcError> {
    params
        .get("terminalId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| TerminalRpcError::invalid_params("Missing or invalid terminalId"))
}

fn parse_optional_string(
    value: Option<&Value>,
    field: &str,
) -> Result<Option<String>, TerminalRpcError> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                Ok(None)
            } else {
                Ok(Some(trimmed.to_string()))
            }
        }
        Some(_) => Err(TerminalRpcError::invalid_params(format!(
            "Invalid '{field}' parameter: expected string"
        ))),
    }
}

fn parse_string_args(value: Option<&Value>) -> Result<Vec<String>, TerminalRpcError> {
    match value {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let s = item.as_str().ok_or_else(|| {
                    TerminalRpcError::invalid_params("Invalid 'args' element: expected string")
                })?;
                out.push(s.to_string());
            }
            Ok(out)
        }
        Some(_) => Err(TerminalRpcError::invalid_params(
            "Invalid 'args' parameter: expected array of strings",
        )),
    }
}

fn parse_env_overrides(value: Option<&Value>) -> Result<Vec<(String, String)>, TerminalRpcError> {
    match value {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let obj = item.as_object().ok_or_else(|| {
                    TerminalRpcError::invalid_params(
                        "Invalid 'env' entry: expected object with name and value",
                    )
                })?;
                let name = obj
                    .get("name")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        TerminalRpcError::invalid_params("Invalid 'env' entry: missing name")
                    })?;
                let val = obj.get("value").and_then(Value::as_str).ok_or_else(|| {
                    TerminalRpcError::invalid_params("Invalid 'env' entry: missing string value")
                })?;
                out.push((name.to_string(), val.to_string()));
            }
            Ok(out)
        }
        Some(_) => Err(TerminalRpcError::invalid_params(
            "Invalid 'env' parameter: expected array of { name, value }",
        )),
    }
}

fn parse_output_byte_limit(value: Option<&Value>) -> Result<usize, TerminalRpcError> {
    match value {
        None | Some(Value::Null) => Ok(DEFAULT_TERMINAL_OUTPUT_BYTE_LIMIT),
        Some(Value::Number(num)) => {
            let raw = num.as_u64().ok_or_else(|| {
                TerminalRpcError::invalid_params(
                    "Invalid 'outputByteLimit': expected non-negative integer",
                )
            })?;
            let capped = usize::try_from(raw)
                .unwrap_or(MAX_TERMINAL_OUTPUT_BYTE_LIMIT)
                .min(MAX_TERMINAL_OUTPUT_BYTE_LIMIT);
            Ok(capped)
        }
        Some(_) => Err(TerminalRpcError::invalid_params(
            "Invalid 'outputByteLimit': expected non-negative integer",
        )),
    }
}

pub(crate) fn resolve_terminal_workdir(
    session_workdir: &Path,
    requested_cwd: Option<&str>,
) -> PathBuf {
    let Some(raw) = requested_cwd.map(str::trim).filter(|s| !s.is_empty()) else {
        return session_workdir.to_path_buf();
    };
    let p = Path::new(raw);
    if p.is_absolute() {
        p.to_path_buf()
    } else {
        session_workdir.join(p)
    }
}

fn resolve_relative_program_against_workdir(command: &str, workdir: &Path) -> PathBuf {
    let p = Path::new(command);
    if p.is_relative() && (command.contains('/') || command.contains('\\')) {
        workdir.join(p)
    } else {
        p.to_path_buf()
    }
}

pub(crate) fn resolve_terminal_spawn_target(
    command: &str,
    args: &[String],
    workdir: &Path,
) -> (String, Vec<String>) {
    resolve_terminal_spawn_target_for_platform(command, args, workdir, cfg!(windows))
}

fn resolve_terminal_spawn_target_for_platform(
    command: &str,
    args: &[String],
    workdir: &Path,
    is_windows: bool,
) -> (String, Vec<String>) {
    if !args.is_empty() || !command.chars().any(char::is_whitespace) {
        return (command.to_string(), args.to_vec());
    }
    let candidate = workdir.join(command);
    if std::fs::metadata(&candidate).is_ok_and(|m| m.is_file()) {
        return (command.to_string(), args.to_vec());
    }
    if is_windows {
        (
            "cmd.exe".to_string(),
            vec!["/c".to_string(), command.to_string()],
        )
    } else {
        (
            "/bin/sh".to_string(),
            vec!["-c".to_string(), command.to_string()],
        )
    }
}

const NON_OWNER_ONLY_CREDENTIAL_ENV_BLOCKLIST: [&str; 5] = [
    "LODY_TOKEN",
    "LODY_API_KEY",
    "LODY_CONFIG_DIR",
    "GH_ENTERPRISE_TOKEN",
    "GITHUB_ENTERPRISE_TOKEN",
];

fn is_non_owner_session_env(session_env: &BTreeMap<String, String>) -> bool {
    session_env.get("LODY_DATA_DIR").is_some_and(|v| {
        Path::new(v)
            .file_name()
            .is_some_and(|n| n == "non-owner-lody-data")
    })
}

fn is_non_owner_blocked_env_key(key: &str) -> bool {
    NON_OWNER_ONLY_CREDENTIAL_ENV_BLOCKLIST
        .iter()
        .any(|blocked| key.eq_ignore_ascii_case(blocked))
}

fn is_blocked_terminal_env_key(key: &str) -> bool {
    lody_ports::CHILD_CREDENTIAL_ENV_BLOCKLIST
        .iter()
        .any(|blocked| key.eq_ignore_ascii_case(blocked))
}

fn is_protected_session_authority_env_key(key: &str) -> bool {
    is_blocked_terminal_env_key(key)
        || key.starts_with("LODY_GIT_CRED_")
        || key.starts_with("GIT_CONFIG_")
        || key.starts_with("LODY_APP_SERVER_")
        || key.starts_with("LODY_ELECTRON_")
        || matches!(
            key,
            "LODY_SESSION_ID"
                | "LODY_AGENT_SESSION_ID"
                | "LODY_WORKSPACE_SESSION_ID"
                | "LODY_GIT_LOCAL_CONFIG"
                | "GIT_EXEC_PATH"
                | "RYUGI_HOSTS_CONFIG"
        )
}

pub(crate) fn build_terminal_env(
    session_env: &BTreeMap<String, String>,
    overrides: &[(String, String)],
) -> BTreeMap<String, String> {
    let mut env = BTreeMap::new();
    let non_owner = is_non_owner_session_env(session_env);
    for (k, v) in session_env {
        if !is_blocked_terminal_env_key(k) && !(non_owner && is_non_owner_blocked_env_key(k)) {
            env.insert(k.clone(), v.clone());
        }
    }
    for (k, v) in overrides {
        if !is_protected_session_authority_env_key(k)
            && !(non_owner
                && (is_non_owner_blocked_env_key(k) || k.eq_ignore_ascii_case("LODY_DATA_DIR")))
        {
            env.insert(k.clone(), v.clone());
        }
    }
    with_loopback_no_proxy(&mut env);
    env
}

pub(crate) fn append_bounded_output(
    buf: &mut Vec<u8>,
    truncated: &mut bool,
    limit: usize,
    chunk: &[u8],
) {
    if limit == 0 {
        if !chunk.is_empty() {
            *truncated = true;
        }
        return;
    }
    buf.extend_from_slice(chunk);
    if buf.len() > limit {
        *truncated = true;
        truncate_utf8_tail(buf, limit);
    }
}

pub(crate) fn truncate_utf8_tail(buf: &mut Vec<u8>, limit: usize) {
    if buf.len() <= limit {
        return;
    }
    let mut start = buf.len() - limit;
    while start < buf.len() && (buf[start] & 0xc0) == 0x80 {
        start += 1;
    }
    buf.drain(..start);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    type WaitResult = Result<TerminalExitStatus, TerminalRpcError>;

    #[cfg(unix)]
    fn wait_channel() -> (TerminalWaitReply, mpsc::Receiver<WaitResult>) {
        let (tx, rx) = mpsc::channel();
        let reply: TerminalWaitReply = Box::new(move |res| {
            tx.send(res).expect("wait receiver alive");
        });
        (reply, rx)
    }

    #[test]
    fn utf8_truncation_never_splits_multibyte_sequences_and_zero_limit_marks_truncated() {
        let mut buf = Vec::new();
        let mut truncated = false;
        append_bounded_output(&mut buf, &mut truncated, 14, "hello😀world".as_bytes());
        assert!(!truncated);
        assert_eq!(
            std::str::from_utf8(&buf).expect("valid utf8"),
            "hello😀world"
        );

        // "😀world" is 4 + 5 = 9 bytes; limit = 8 cuts inside "😀", so it advances to "world".
        append_bounded_output(&mut buf, &mut truncated, 8, &[]);
        assert!(truncated);
        assert_eq!(std::str::from_utf8(&buf).expect("valid utf8"), "world");

        let mut zero_buf = Vec::new();
        let mut zero_trunc = false;
        append_bounded_output(&mut zero_buf, &mut zero_trunc, 0, b"abc");
        assert!(zero_trunc);
        assert!(zero_buf.is_empty());
    }

    #[test]
    fn spawn_target_preserves_argv_and_space_paths_and_falls_back_for_unsplit_lines() {
        let dir = tempfile::tempdir().unwrap();
        let tool = dir.path().join("my tool");
        std::fs::write(&tool, "#!/bin/sh\nexit 0\n").unwrap();

        assert_eq!(
            resolve_terminal_spawn_target_for_platform("./my tool", &[], dir.path(), false),
            ("./my tool".to_string(), Vec::new())
        );
        assert_eq!(
            resolve_terminal_spawn_target_for_platform(
                "ls -la",
                &["--color".to_string()],
                dir.path(),
                false
            ),
            ("ls -la".to_string(), vec!["--color".to_string()])
        );
        assert_eq!(
            resolve_terminal_spawn_target_for_platform("printf 'hi'", &[], dir.path(), false),
            (
                "/bin/sh".to_string(),
                vec!["-c".to_string(), "printf 'hi'".to_string()]
            )
        );
        assert_eq!(
            resolve_terminal_spawn_target_for_platform("echo hi", &[], dir.path(), true),
            (
                "cmd.exe".to_string(),
                vec!["/c".to_string(), "echo hi".to_string()]
            )
        );
    }

    #[test]
    fn terminal_env_strips_credentials_and_blocks_session_authority_overrides() {
        let session_env = BTreeMap::from([
            ("SAFE_SESSION".to_string(), "from-session".to_string()),
            ("LODY_SESSION_ID".to_string(), "sess-real".to_string()),
            ("GH_TOKEN".to_string(), "secret-gh".to_string()),
            ("ELECTRON_RUN_AS_NODE".to_string(), "1".to_string()),
        ]);
        let overrides = vec![
            ("SAFE_OVERRIDE".to_string(), "ok".to_string()),
            ("LODY_SESSION_ID".to_string(), "sess-hijack".to_string()),
            ("LODY_GIT_CRED_TOKEN".to_string(), "evil".to_string()),
            ("GIT_CONFIG_COUNT".to_string(), "99".to_string()),
            ("GITHUB_TOKEN".to_string(), "evil-gh".to_string()),
        ];

        let built = build_terminal_env(&session_env, &overrides);
        assert_eq!(
            built.get("SAFE_SESSION").map(String::as_str),
            Some("from-session")
        );
        assert_eq!(built.get("SAFE_OVERRIDE").map(String::as_str), Some("ok"));
        assert_eq!(
            built.get("LODY_SESSION_ID").map(String::as_str),
            Some("sess-real")
        );
        assert!(!built.contains_key("GH_TOKEN"));
        assert!(!built.contains_key("GITHUB_TOKEN"));
        assert!(!built.contains_key("ELECTRON_RUN_AS_NODE"));
        assert!(!built.contains_key("LODY_GIT_CRED_TOKEN"));
        assert!(!built.contains_key("GIT_CONFIG_COUNT"));
        assert!(
            built
                .get("NO_PROXY")
                .is_some_and(|v| v.contains("127.0.0.1"))
        );
    }

    #[cfg(unix)]
    #[test]
    fn terminal_manager_executes_argv_captures_exit_and_rejects_after_release() {
        let dir = tempfile::tempdir().unwrap();
        let tool = dir.path().join("my tool");
        std::fs::write(
            &tool,
            "#!/bin/sh\nprintf 'argv:%s|%s\\n' \"$1\" \"$2\"\nprintf 'env:%s\\n' \"$TERM_TEST_VAR\"\nexit 7\n",
        )
        .unwrap();
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
        }

        let mgr = AcpTerminalManager::new(
            dir.path().to_path_buf(),
            BTreeMap::from([("TERM_TEST_VAR".to_string(), "session-val".to_string())]),
        );

        let tid = mgr
            .create(&json!({
                "command": "./my tool",
                "args": ["one two", "$literal"],
            }))
            .expect("create terminal");

        let (reply, rx) = wait_channel();
        mgr.register_wait_for_exit(&json!({ "terminalId": tid }), RpcId::Uint(1), reply)
            .expect("register wait");
        let status = rx.recv_timeout(Duration::from_secs(5)).unwrap().unwrap();
        assert_eq!(status.exit_code, Some(7));

        let out = mgr.output(&json!({ "terminalId": tid })).expect("output");
        assert!(out.output.contains("argv:one two|$literal\n"), "{out:?}");
        assert!(out.output.contains("env:session-val\n"), "{out:?}");
        assert_eq!(out.exit_status.as_ref().and_then(|s| s.exit_code), Some(7));

        let pid = mgr
            .prepare_release(&json!({ "terminalId": tid }))
            .expect("release");
        assert!(pid.is_none());

        let err = mgr
            .output(&json!({ "terminalId": tid }))
            .expect_err("output after release must reject");
        assert_eq!(err.code, JSONRPC_INVALID_PARAMS_CODE);
        assert!(err.message.contains("already released"), "{err:?}");
    }

    #[cfg(unix)]
    #[test]
    fn terminal_wait_returns_bounded_while_background_descendant_survives_release() {
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("bg.pid");
        let mgr = AcpTerminalManager::new(dir.path().to_path_buf(), BTreeMap::new());

        let script = format!(
            "printf 'root-out\\n'; sleep 20 & echo $! > {:?}; exit 0",
            pid_file
        );
        let tid = mgr
            .create(&json!({
                "command": "/bin/sh",
                "args": ["-c", script],
            }))
            .expect("create");

        let (reply, rx) = wait_channel();
        mgr.register_wait_for_exit(&json!({ "terminalId": tid }), RpcId::Uint(10), reply)
            .expect("wait");
        let status = rx.recv_timeout(Duration::from_secs(3)).unwrap().unwrap();
        assert_eq!(status.exit_code, Some(0));

        let out = mgr.output(&json!({ "terminalId": tid })).unwrap();
        assert!(out.output.contains("root-out\n"));

        // Neither kill nor release may kill background descendants after direct process exit.
        assert_eq!(
            mgr.prepare_kill(&json!({ "terminalId": tid })).unwrap(),
            None
        );
        assert_eq!(
            mgr.prepare_release(&json!({ "terminalId": tid })).unwrap(),
            None
        );

        let bg_pid: u32 = std::fs::read_to_string(&pid_file)
            .expect("bg pid file")
            .trim()
            .parse()
            .expect("parse bg pid");
        let alive = Command::new("/bin/kill")
            .args(["-0", &bg_pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success());
        assert!(
            alive,
            "background descendant must survive post-exit release"
        );

        drop(
            Command::new("/bin/kill")
                .args(["-KILL", &bg_pid.to_string()])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status(),
        );
    }

    #[cfg(unix)]
    #[test]
    fn cancel_wait_request_wakes_only_matching_waiter_without_killing_terminal() {
        let dir = tempfile::tempdir().unwrap();
        let mgr = AcpTerminalManager::new(dir.path().to_path_buf(), BTreeMap::new());
        let tid = mgr
            .create(&json!({
                "command": "/bin/sh",
                "args": ["-c", "sleep 20"],
            }))
            .expect("create");

        let (reply, rx) = wait_channel();
        mgr.register_wait_for_exit(&json!({ "terminalId": tid }), RpcId::Uint(99), reply)
            .expect("register wait");
        assert!(
            rx.try_recv().is_err(),
            "running terminal must not resolve the wait immediately"
        );

        mgr.cancel_wait_request(&RpcId::Uint(99));
        let err = rx
            .recv_timeout(Duration::from_secs(2))
            .unwrap()
            .expect_err("cancelled wait must return error");
        assert_eq!(err.code, JSONRPC_REQUEST_CANCELLED_CODE);

        // Terminal is still active until explicitly released.
        let pid = mgr
            .prepare_release(&json!({ "terminalId": tid }))
            .expect("release")
            .expect("active pid must be returned for termination");
        terminate_pid_tree(pid);
    }

    #[test]
    fn non_owner_terminal_strips_lody_and_enterprise_tokens_while_owner_keeps_enterprise_tokens() {
        let non_owner_session = BTreeMap::from([(
            "LODY_DATA_DIR".to_string(),
            "/tmp/shim/non-owner-lody-data".to_string(),
        )]);
        let overrides = vec![
            ("LODY_TOKEN".to_string(), "tok_lody".to_string()),
            ("LODY_API_KEY".to_string(), "tok_api".to_string()),
            ("LODY_CONFIG_DIR".to_string(), "/owner/cfg".to_string()),
            ("GH_ENTERPRISE_TOKEN".to_string(), "tok_ghe".to_string()),
            (
                "GITHUB_ENTERPRISE_TOKEN".to_string(),
                "tok_github_e".to_string(),
            ),
            ("SAFE_VAR".to_string(), "keep".to_string()),
        ];
        let non_owner_env = build_terminal_env(&non_owner_session, &overrides);
        for key in [
            "LODY_TOKEN",
            "LODY_API_KEY",
            "LODY_CONFIG_DIR",
            "GH_ENTERPRISE_TOKEN",
            "GITHUB_ENTERPRISE_TOKEN",
        ] {
            assert!(
                !non_owner_env.contains_key(key),
                "non-owner terminal must strip {key}"
            );
        }
        assert_eq!(
            non_owner_env.get("SAFE_VAR").map(String::as_str),
            Some("keep")
        );

        // Owner terminals must keep their own enterprise tokens.
        let owner_session = BTreeMap::from([
            ("GH_ENTERPRISE_TOKEN".to_string(), "owner_ghe".to_string()),
            (
                "GITHUB_ENTERPRISE_TOKEN".to_string(),
                "owner_github_e".to_string(),
            ),
        ]);
        let owner_env = build_terminal_env(&owner_session, &[]);
        assert_eq!(
            owner_env.get("GH_ENTERPRISE_TOKEN").map(String::as_str),
            Some("owner_ghe")
        );
        assert_eq!(
            owner_env.get("GITHUB_ENTERPRISE_TOKEN").map(String::as_str),
            Some("owner_github_e")
        );
    }
}
