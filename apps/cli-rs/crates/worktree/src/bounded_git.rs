use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum GitRunOutcome {
    Ok(Vec<u8>),
    OutputLimitExceeded(Vec<u8>),
    TimedOut,
    Failed,
}

/// The same deadline covers writing stdin, draining stdout and reaping the process.
/// There are no reader threads to join if a helper inherits a pipe.
pub(crate) fn run_program_bounded(
    program: &str,
    root: &Path,
    args: &[&str],
    input: Option<&[u8]>,
    max_bytes: usize,
    timeout: Duration,
    cancel: Option<&AtomicBool>,
) -> GitRunOutcome {
    let run = || {
        let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
        else {
            return GitRunOutcome::Failed;
        };
        let result = runtime.block_on(async {
            let mut cmd = Command::new(program);
            cmd.current_dir(root)
                .args(args)
                .stdin(if input.is_some() {
                    Stdio::piped()
                } else {
                    Stdio::null()
                })
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true);
            #[cfg(unix)]
            cmd.process_group(0);
            let Ok(mut child) = cmd.spawn() else {
                return GitRunOutcome::Failed;
            };
            #[cfg(unix)]
            let group = child
                .id()
                .and_then(|pid| i32::try_from(pid).ok())
                .and_then(rustix::process::Pid::from_raw);
            let Some(stdout) = child.stdout.take() else {
                return GitRunOutcome::Failed;
            };
            let stdin = child.stdin.take();
            let send = async move {
                if let (Some(mut writer), Some(data)) = (stdin, input) {
                    writer
                        .write_all(data)
                        .await
                        .map_err(|_| GitRunOutcome::Failed)?;
                }
                Ok::<_, GitRunOutcome>(())
            };
            let receive = async move {
                let mut bytes = Vec::new();
                stdout
                    .take((max_bytes as u64).saturating_add(1))
                    .read_to_end(&mut bytes)
                    .await
                    .map_err(|_| GitRunOutcome::Failed)?;
                if bytes.len() > max_bytes {
                    bytes.truncate(max_bytes);
                    return Err(GitRunOutcome::OutputLimitExceeded(bytes));
                }
                Ok(bytes)
            };
            let finish = async {
                let ((), bytes) = tokio::try_join!(send, receive)?;
                if child.wait().await.is_ok_and(|status| status.success()) {
                    Ok(GitRunOutcome::Ok(bytes))
                } else {
                    Ok(GitRunOutcome::Failed)
                }
            };
            let cancellation = async {
                if let Some(flag) = cancel {
                    while !flag.load(Ordering::Acquire) {
                        tokio::time::sleep(Duration::from_millis(25)).await;
                    }
                } else {
                    std::future::pending::<()>().await;
                }
            };
            let result = tokio::select! {
                result = finish => result,
                () = tokio::time::sleep(timeout) => Err(GitRunOutcome::TimedOut),
                () = cancellation => Err(GitRunOutcome::Failed),
            };
            match result {
                Ok(outcome) => outcome,
                Err(outcome) => {
                    #[cfg(unix)]
                    if let Some(pgid) = group {
                        use lody_telemetry::ResultObserveExt as _;
                        rustix::process::kill_process_group(pgid, rustix::process::Signal::KILL)
                            .log_trace_if_err("git.kill_process_group");
                    }
                    drop(tokio::time::timeout(Duration::from_secs(1), child.kill()).await);
                    outcome
                }
            }
        });
        runtime.shutdown_timeout(Duration::from_secs(1));
        result
    };
    if tokio::runtime::Handle::try_current().is_ok() {
        std::thread::scope(|scope| scope.spawn(run).join().unwrap_or(GitRunOutcome::Failed))
    } else {
        run()
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn closing_stdout_does_not_end_the_process_deadline() {
        let result = run_program_bounded(
            "/bin/sh",
            Path::new("."),
            &["-c", "exec 1>&-; while :; do :; done"],
            None,
            100,
            Duration::ZERO,
            None,
        );
        assert_eq!(result, GitRunOutcome::TimedOut);
    }
}
