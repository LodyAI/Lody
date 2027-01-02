//! Runs a project's worktree setup or cleanup script and shows it in the conversation.
//!
//! Matches `worktree-setup-runner.ts` and `worktree-script-history.ts`: one login shell takes the
//! script line by line, the first failing line stops it, and a failure, timeout or cancellation
//! ends every process the script started.

use crate::session_history_sink::LoroHistorySink;
use lody_telemetry::ResultObserveExt as _;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt as _, AsyncWriteExt as _};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{mpsc, watch};
use tokio_util::sync::CancellationToken;

const DEFAULT_TIMEOUT_MS: u64 = 10 * 60 * 1000;
const ERROR_OUTPUT_MAX_BYTES: usize = 16_000;
const HISTORY_OUTPUT_MAX_BYTES: usize = 128_000;
const HISTORY_FLUSH_INTERVAL: Duration = Duration::from_millis(250);
const HISTORY_FINAL_WRITE_WAIT: Duration = Duration::from_secs(1);
const TERMINATE_GRACE: Duration = Duration::from_secs(2);
/// How long output already written by an exited shell may take to arrive.
const EXIT_DRAIN: Duration = Duration::from_millis(200);

#[cfg(windows)]
const SHELL: &str = "powershell";
#[cfg(not(windows))]
const SHELL: &str = "bash";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ScriptPhase {
    Setup,
    Cleanup,
}

impl ScriptPhase {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Setup => "setup",
            Self::Cleanup => "cleanup",
        }
    }
}

/// `WorktreeSetupScriptConfig`, as Settings stores it for a local project or a shared repository.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorktreeScriptConfig {
    #[serde(default)]
    pub scripts: BTreeMap<String, String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

impl WorktreeScriptConfig {
    fn lines(&self) -> Vec<String> {
        self.scripts
            .get(SHELL)
            .map(|script| {
                script
                    .lines()
                    .map(str::trim)
                    .filter(|line| !line.is_empty())
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ScriptError {
    Failed(String),
    Cancelled,
}

pub(crate) struct WorktreeScript<'a> {
    pub phase: ScriptPhase,
    pub config: &'a WorktreeScriptConfig,
    pub workdir: &'a Path,
    pub branch: &'a str,
    pub repo_full_name: Option<&'a str>,
    pub local_project_id: Option<&'a str>,
    /// The conversation that shows the script.
    pub sink: &'a LoroHistorySink,
    pub before_turn_id: Option<&'a str>,
    pub cancel: &'a CancellationToken,
}

/// Runs the script to its end. Without a script for this platform it does nothing.
pub(crate) async fn run_worktree_script(script: WorktreeScript<'_>) -> Result<(), ScriptError> {
    let lines = script.config.lines();
    if lines.is_empty() {
        return Ok(());
    }
    if script.cancel.is_cancelled() {
        return Err(ScriptError::Cancelled);
    }
    let phase = script.phase.as_str();
    script
        .sink
        .publish_worktree_script_presence(&format!("Running worktree {phase}"));
    let mut history = ScriptHistory::start(&script);
    let result = run_lines(&script, &lines, &mut history).await;
    history.finish(result.is_ok()).await;
    result
}

async fn run_lines(
    script: &WorktreeScript<'_>,
    lines: &[String],
    history: &mut ScriptHistory,
) -> Result<(), ScriptError> {
    let phase = script.phase.as_str();
    let mut shell = ScriptShell::start(script)?;
    let timeout_ms = script.config.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS);
    let result = tokio::select! {
        biased;
        () = script.cancel.cancelled() => Err(ScriptError::Cancelled),
        () = tokio::time::sleep(Duration::from_millis(timeout_ms)) => Err(ScriptError::Failed(
            format!("Worktree {phase} timed out after {timeout_ms}ms."),
        )),
        result = shell.run(phase, lines, history) => result,
    };
    if result.is_err() {
        // A successful script may leave services running on purpose; any other end leaves nothing.
        shell.terminate().await;
        history.end_open_step();
    }
    result
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Stream {
    Out,
    Err,
}

struct ScriptShell {
    child: Child,
    pid: Option<u32>,
    stdin: ChildStdin,
    output: mpsc::Receiver<(Stream, Vec<u8>)>,
}

impl ScriptShell {
    fn start(script: &WorktreeScript<'_>) -> Result<Self, ScriptError> {
        let phase = script.phase.as_str();
        let session_id = &script.sink.session_id;
        #[cfg(windows)]
        let mut command = {
            let mut command = Command::new("powershell.exe");
            command.args([
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                "-",
            ]);
            command
        };
        #[cfg(not(windows))]
        let mut command = {
            let mut command = Command::new("bash");
            // Its own group, so ending the script reaches everything it started.
            command.arg("-l").process_group(0);
            command
        };
        command
            .current_dir(script.workdir)
            .env("LODY_WORKSPACE_ID", &script.sink.workspace_id.0)
            .env("LODY_SESSION_ID", session_id)
            .env("LODY_AGENT_SESSION_ID", session_id)
            .env("LODY_WORKTREE_PATH", script.workdir)
            .env("LODY_WORKTREE_BRANCH", script.branch)
            .env("LODY_WORKTREE_SCRIPT_PHASE", phase)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(repo) = script.repo_full_name {
            command.env("LODY_GITHUB_REPO", repo);
        }
        if let Some(project) = script.local_project_id {
            command.env("LODY_LOCAL_PROJECT_ID", project);
        }
        let failed = |detail: &str| {
            ScriptError::Failed(format!("Worktree {phase} shell could not start: {detail}"))
        };
        let mut child = command.spawn().map_err(|err| failed(&err.to_string()))?;
        let (Some(stdin), Some(stdout), Some(stderr)) =
            (child.stdin.take(), child.stdout.take(), child.stderr.take())
        else {
            return Err(failed("missing pipes"));
        };
        let (tx, output) = mpsc::channel(64);
        lody_task_scope::spawn_named(
            "runtime.worktree_script_stdout",
            forward(Stream::Out, stdout, tx.clone()),
        );
        lody_task_scope::spawn_named(
            "runtime.worktree_script_stderr",
            forward(Stream::Err, stderr, tx),
        );
        Ok(Self {
            pid: child.id(),
            child,
            stdin,
            output,
        })
    }

    async fn run(
        &mut self,
        phase: &str,
        lines: &[String],
        history: &mut ScriptHistory,
    ) -> Result<(), ScriptError> {
        for (index, line) in lines.iter().enumerate() {
            history.start_step(line);
            let Some(exit_code) = self.run_line(phase, index, line, history).await? else {
                return Err(ScriptError::Failed(format!(
                    "Worktree {phase} shell exited before command completed: {line}"
                )));
            };
            history.end_step(exit_code);
            if exit_code != 0 {
                let output = history.error_output();
                return Err(ScriptError::Failed(if output.is_empty() {
                    format!(
                        "Worktree {phase} failed at command \"{line}\" with exit code {exit_code}."
                    )
                } else {
                    format!(
                        "Worktree {phase} failed at command \"{line}\" with exit code {exit_code}:\n{output}"
                    )
                }));
            }
        }
        self.write(phase, "exit\n").await?;
        let status = self.child.wait().await;
        match status {
            Ok(status) if status.success() => Ok(()),
            Ok(status) => Err(ScriptError::Failed(format!(
                "Worktree {phase} shell failed with {status}."
            ))),
            Err(err) => Err(ScriptError::Failed(format!(
                "Worktree {phase} shell could not be awaited: {err}"
            ))),
        }
    }

    /// Runs one line; `None` when the shell exits instead of finishing it.
    async fn run_line(
        &mut self,
        phase: &str,
        index: usize,
        line: &str,
        history: &mut ScriptHistory,
    ) -> Result<Option<i32>, ScriptError> {
        let marker = format!(
            "__LODY_WORKTREE_STEP_DONE_{}_{index}:",
            uuid::Uuid::new_v4().simple()
        );
        self.write(phase, &step_input(line, &marker)).await?;
        let mut out = MarkerReader::new(&marker);
        let mut err = MarkerReader::new(&marker);
        let mut exited = false;
        loop {
            let chunk = if exited {
                tokio::time::timeout(EXIT_DRAIN, self.output.recv())
                    .await
                    .unwrap_or(None)
            } else {
                tokio::select! {
                    biased;
                    chunk = self.output.recv() => chunk,
                    _ = self.child.wait() => {
                        exited = true;
                        continue;
                    }
                }
            };
            let Some((stream, bytes)) = chunk else {
                history.output(Stream::Out, &out.rest());
                history.output(Stream::Err, &err.rest());
                return Ok(None);
            };
            let reader = if stream == Stream::Out {
                &mut out
            } else {
                &mut err
            };
            history.output(stream, &reader.push(&bytes));
            if let (Some(code), Some(_)) = (out.exit_code, err.exit_code) {
                return Ok(Some(code));
            }
        }
    }

    async fn write(&mut self, phase: &str, input: &str) -> Result<(), ScriptError> {
        let written = async {
            self.stdin.write_all(input.as_bytes()).await?;
            self.stdin.flush().await
        };
        written.await.map_err(|err| {
            ScriptError::Failed(format!(
                "Worktree {phase} shell stdin is not writable: {err}"
            ))
        })
    }

    /// TERM to the whole group, then KILL to whatever is left after the grace period.
    #[cfg(unix)]
    async fn terminate(&mut self) {
        use rustix::process::{Pid, Signal, kill_process_group, test_kill_process_group};
        let Some(group) = self
            .pid
            .and_then(|pid| i32::try_from(pid).ok())
            .and_then(Pid::from_raw)
        else {
            return;
        };
        kill_process_group(group, Signal::TERM).log_trace_if_err("worktree_script.term");
        let ended = tokio::time::timeout(TERMINATE_GRACE, async {
            self.child
                .wait()
                .await
                .log_debug_if_err("worktree_script.wait");
            while test_kill_process_group(group).is_ok() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await;
        if ended.is_err() {
            kill_process_group(group, Signal::KILL).log_trace_if_err("worktree_script.kill");
            self.child
                .wait()
                .await
                .log_debug_if_err("worktree_script.wait");
        }
    }

    #[cfg(not(unix))]
    async fn terminate(&mut self) {
        if let Some(pid) = self.pid {
            Command::new("taskkill")
                .args(["/PID", &pid.to_string(), "/T", "/F"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .await
                .log_debug_if_err("worktree_script.taskkill");
        }
        tokio::time::timeout(TERMINATE_GRACE, self.child.wait())
            .await
            .log_debug_if_err("worktree_script.wait");
    }
}

/// Keeps draining after the script so a service it left running never blocks on its output.
async fn forward(
    stream: Stream,
    mut pipe: impl AsyncRead + Unpin,
    tx: mpsc::Sender<(Stream, Vec<u8>)>,
) {
    let mut chunk = vec![0u8; 8192];
    while let Ok(read) = pipe.read(&mut chunk).await {
        if read == 0 {
            break;
        }
        tx.send((stream, chunk[..read].to_vec()))
            .await
            .log_trace_if_err("worktree_script.output_after_end");
    }
}

fn step_input(line: &str, marker: &str) -> String {
    if cfg!(windows) {
        format!(
            "{line}\n$__lody_status = if ($?) {{ 0 }} elseif ($LASTEXITCODE -is [int]) {{ $LASTEXITCODE }} else {{ 1 }}\n\
             [Console]::Out.WriteLine(\"{marker}{{0}}__\", $__lody_status)\n\
             [Console]::Error.WriteLine(\"{marker}{{0}}__\", $__lody_status)\n"
        )
    } else {
        format!(
            "{line}\n__lody_status=$?\n\
             printf '\\n{marker}%s__\\n' \"$__lody_status\"\n\
             printf '\\n{marker}%s__\\n' \"$__lody_status\" >&2\n"
        )
    }
}

/// Splits a stream into the command's own output and the line that ends its step.
struct MarkerReader {
    marker: Vec<u8>,
    buffer: Vec<u8>,
    exit_code: Option<i32>,
}

impl MarkerReader {
    fn new(marker: &str) -> Self {
        Self {
            marker: marker.as_bytes().to_vec(),
            buffer: Vec::new(),
            exit_code: None,
        }
    }

    /// Adds bytes and returns the output that certainly precedes the marker.
    fn push(&mut self, bytes: &[u8]) -> String {
        if self.exit_code.is_some() {
            return String::from_utf8_lossy(bytes).into_owned();
        }
        self.buffer.extend_from_slice(bytes);
        let found = self
            .buffer
            .windows(self.marker.len())
            .position(|window| window == self.marker);
        let mut end = found.unwrap_or_else(|| {
            // Keep what could be the start of a marker, with the line break before it.
            self.buffer.len().saturating_sub(self.marker.len() + 1)
        });
        if let Some(at) = found {
            let tail = &self.buffer[at + self.marker.len()..];
            if let Some(close) = tail.windows(2).position(|window| window == b"__") {
                self.exit_code = Some(
                    std::str::from_utf8(&tail[..close])
                        .ok()
                        .and_then(|code| code.parse().ok())
                        .unwrap_or(1),
                );
            }
            for line_break in *b"\n\r" {
                if end > 0 && self.buffer[end - 1] == line_break {
                    end -= 1;
                }
            }
            if self.exit_code.is_none() {
                return String::new();
            }
        } else {
            while end > 0 && self.buffer[end] & 0b1100_0000 == 0b1000_0000 {
                end -= 1;
            }
        }
        let output = String::from_utf8_lossy(&self.buffer[..end]).into_owned();
        self.buffer.drain(..end);
        output
    }

    fn rest(&mut self) -> String {
        String::from_utf8_lossy(&std::mem::take(&mut self.buffer)).into_owned()
    }
}

struct Step {
    command: String,
    status: &'static str,
    output: String,
    truncated: bool,
    exit_code: Option<i32>,
    started_at: u64,
    ended_at: Option<u64>,
}

/// The `worktree_script` entry. One writer task publishes only the latest state, so slow storage
/// never delays the script and an older state never replaces a newer one.
struct ScriptHistory {
    sink: LoroHistorySink,
    id: String,
    phase: &'static str,
    started_at: u64,
    timestamp: String,
    steps: Vec<Step>,
    stdout_tail: String,
    stderr_tail: String,
    latest: watch::Sender<Value>,
    finished: CancellationToken,
    writer: tokio::task::JoinHandle<()>,
}

impl ScriptHistory {
    fn start(script: &WorktreeScript<'_>) -> Self {
        let sink = script.sink.clone();
        let phase = script.phase.as_str();
        let started_at = sink.clock.now_epoch_ms().as_u64();
        let timestamp = sink.clock.now_iso_utc();
        let id = format!("worktree-script-{phase}-{}", uuid::Uuid::new_v4());
        let (latest, mut updates) = watch::channel(Value::Null);
        let finished = CancellationToken::new();
        let writer = lody_task_scope::spawn_tracked_named("runtime.worktree_script_writer", {
            let sink = sink.clone();
            let before_turn_id = script.before_turn_id.map(str::to_owned);
            let finished = finished.clone();
            async move {
                while updates.changed().await.is_ok() {
                    let entry = updates.borrow_and_update().clone();
                    sink.upsert_worktree_script(entry, before_turn_id.clone())
                        .await;
                    tokio::select! {
                        () = finished.cancelled() => {}
                        () = tokio::time::sleep(HISTORY_FLUSH_INTERVAL) => {}
                    }
                }
            }
        });
        let history = Self {
            sink,
            id,
            phase,
            started_at,
            timestamp,
            steps: Vec::new(),
            stdout_tail: String::new(),
            stderr_tail: String::new(),
            latest,
            finished,
            writer,
        };
        history.publish("in_progress", None);
        history
    }

    fn now(&self) -> u64 {
        self.sink.clock.now_epoch_ms().as_u64()
    }

    fn start_step(&mut self, command: &str) {
        self.stdout_tail.clear();
        self.stderr_tail.clear();
        self.steps.push(Step {
            command: command.to_owned(),
            status: "in_progress",
            output: String::new(),
            truncated: false,
            exit_code: None,
            started_at: self.now(),
            ended_at: None,
        });
        self.publish("in_progress", None);
    }

    fn output(&mut self, stream: Stream, chunk: &str) {
        if chunk.is_empty() {
            return;
        }
        let tail = match stream {
            Stream::Out => &mut self.stdout_tail,
            Stream::Err => &mut self.stderr_tail,
        };
        push_tail(tail, chunk, ERROR_OUTPUT_MAX_BYTES);
        let Some(step) = self.steps.last_mut() else {
            return;
        };
        let was_truncated = step.truncated;
        step.truncated |= push_tail(&mut step.output, chunk, HISTORY_OUTPUT_MAX_BYTES);
        // Past the limit the window slides on every chunk; its end is stored with the step.
        if !was_truncated {
            self.publish("in_progress", None);
        }
    }

    fn end_step(&mut self, exit_code: i32) {
        let now = self.now();
        if let Some(step) = self.steps.last_mut() {
            step.status = if exit_code == 0 {
                "completed"
            } else {
                "failed"
            };
            step.exit_code = Some(exit_code);
            step.ended_at = Some(now);
        }
        self.publish("in_progress", None);
    }

    fn end_open_step(&mut self) {
        let now = self.now();
        if let Some(step) = self
            .steps
            .last_mut()
            .filter(|step| step.status == "in_progress")
        {
            step.status = "failed";
            step.ended_at = Some(now);
        }
    }

    fn error_output(&self) -> String {
        [self.stdout_tail.trim(), self.stderr_tail.trim()]
            .into_iter()
            .filter(|text| !text.is_empty())
            .collect::<Vec<_>>()
            .join("\n")
    }

    async fn finish(self, completed: bool) {
        self.publish(
            if completed { "completed" } else { "failed" },
            Some(self.now()),
        );
        let Self {
            latest,
            finished,
            writer,
            ..
        } = self;
        drop(latest);
        finished.cancel();
        // The write still completes in the background when storage is slower than this.
        tokio::time::timeout(HISTORY_FINAL_WRITE_WAIT, writer)
            .await
            .log_debug_if_err("worktree_script.final_history_write");
    }

    fn publish(&self, status: &str, ended_at: Option<u64>) {
        let steps: Vec<Value> = self
            .steps
            .iter()
            .map(|step| {
                let mut value = json!({
                    "command": step.command,
                    "status": step.status,
                    "output": step.output,
                    "startedAt": step.started_at,
                });
                if step.truncated {
                    value["truncated"] = json!(true);
                }
                if let Some(code) = step.exit_code {
                    value["exitStatus"] = json!({ "exitCode": code, "signal": null });
                }
                if let Some(ended_at) = step.ended_at {
                    value["endedAt"] = json!(ended_at);
                }
                value
            })
            .collect();
        let mut item = json!({
            "type": "worktree_script",
            "phase": self.phase,
            "status": status,
            "steps": steps,
            "startedAt": self.started_at,
        });
        let mut entry = json!({
            "id": self.id,
            "role": "system",
            "timestamp": self.timestamp,
            "startedAt": self.started_at,
            "fileDiff": [],
        });
        if let Some(ended_at) = ended_at {
            item["endedAt"] = json!(ended_at);
            entry["endedAt"] = json!(ended_at);
            entry["finished"] = json!(true);
        }
        entry["items"] = json!([item]);
        self.latest.send_replace(entry);
    }
}

/// Appends and keeps the last `max` bytes; true when something was cut.
fn push_tail(text: &mut String, chunk: &str, max: usize) -> bool {
    text.push_str(chunk);
    if text.len() <= max {
        return false;
    }
    let mut cut = text.len() - max;
    while !text.is_char_boundary(cut) {
        cut += 1;
    }
    text.drain(..cut);
    true
}
