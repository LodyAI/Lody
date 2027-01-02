//! User login-shell environment probe and background cache.
//!
//! Mirrors `packages/shared/src/node/login-shell-env.ts` and
//! `apps/cli/src/agent/login-shell-env.ts`. Never logs environment values.

use lody_ports::ClockPort;
use parking_lot::{Condvar, Mutex};
use std::collections::BTreeMap;
use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

const DELIMITER: &str = "_LODY_SHELL_ENV_DELIMITER_";
const MAX_OUTPUT_BYTES: usize = 8 * 1024 * 1024;
pub const DEFAULT_PROBE_TIMEOUT: Duration = Duration::from_secs(15);
pub const DEFAULT_WAIT_TIMEOUT: Duration = Duration::from_secs(3);
const INTERACTIVE_BUDGET_CAP: Duration = Duration::from_secs(8);
const NON_INTERACTIVE_RESERVE: Duration = Duration::from_secs(4);
#[cfg(unix)]
const FALLBACK_SHELLS: &[&str] = &["/bin/zsh", "/bin/bash"];

const PROBE_ENV: &[(&str, &str)] = &[
    ("DISABLE_AUTO_UPDATE", "true"),
    ("ZSH_TMUX_AUTOSTARTED", "true"),
    ("ZSH_TMUX_AUTOSTART", "false"),
    ("ZSH_DISABLE_COMPFIX", "true"),
    ("POWERLEVEL9K_INSTANT_PROMPT", "off"),
    ("LODY_SHELL_ENV_PROBE", "1"),
];

#[cfg(unix)]
fn probe_script(shell: &str, interactive: bool) -> String {
    let bash_rc = if interactive && shell.ends_with("/bash") {
        "source ~/.bashrc >/dev/null 2>&1 || true; "
    } else {
        ""
    };
    format!(
        "{bash_rc}printf '%s' \"{DELIMITER}\"; command env -0 2>/dev/null || command env; printf '%s' \"{DELIMITER}\"; exit"
    )
}

#[cfg(unix)]
fn interactive_attempt_budget(remaining: Duration) -> Duration {
    if remaining <= Duration::from_millis(1) {
        return remaining;
    }
    if remaining >= INTERACTIVE_BUDGET_CAP + NON_INTERACTIVE_RESERVE {
        return INTERACTIVE_BUDGET_CAP;
    }
    let two_thirds = (remaining.as_millis() as u64).saturating_mul(2) / 3;
    Duration::from_millis(two_thirds.max(1))
}

fn has_complete_output(bytes: &[u8]) -> bool {
    let delim = DELIMITER.as_bytes();
    let Some(first) = bytes.windows(delim.len()).position(|w| w == delim) else {
        return false;
    };
    let rest = &bytes[first + delim.len()..];
    rest.windows(delim.len()).any(|w| w == delim)
}

pub fn parse_login_shell_env_output(stdout: &str) -> Option<BTreeMap<String, String>> {
    let mut parts = stdout.split(DELIMITER);
    let _before = parts.next()?;
    let section = parts.next()?;
    let sep = if section.contains('\0') { '\0' } else { '\n' };
    let mut parsed = BTreeMap::new();
    for entry in section.split(sep) {
        let Some((key, value)) = entry.split_once('=') else {
            continue;
        };
        if key.is_empty() {
            continue;
        }
        parsed.insert(key.to_owned(), value.to_owned());
    }
    (!parsed.is_empty()).then_some(parsed)
}

fn restore_probe_env(
    mut parsed: BTreeMap<String, String>,
    base_env: &BTreeMap<String, String>,
) -> BTreeMap<String, String> {
    for (key, _) in PROBE_ENV {
        match base_env.get(*key) {
            Some(original) => {
                parsed.insert((*key).to_owned(), original.clone());
            }
            None => {
                parsed.remove(*key);
            }
        }
    }
    parsed
}

fn shell_env_disabled(base_env: &BTreeMap<String, String>) -> bool {
    base_env
        .get("LODY_DISABLE_SHELL_ENV")
        .is_some_and(|v| v == "1")
}

#[derive(Debug)]
enum AttemptOutcome {
    Complete(BTreeMap<String, String>),
    TimedOutOrTooLarge,
    UnavailableOrFailed,
}

#[cfg(unix)]
struct ShellGroupGuard {
    child: std::process::Child,
    armed: bool,
}

#[cfg(unix)]
impl ShellGroupGuard {
    fn kill_group(&self) {
        if let Some(pgid) = rustix::process::Pid::from_raw(self.child.id() as i32) {
            match rustix::process::kill_process_group(pgid, rustix::process::Signal::KILL) {
                // The whole group has already exited.
                Ok(()) | Err(rustix::io::Errno::SRCH) => {}
                Err(error) => {
                    lody_telemetry::tracing::debug!(%error, "could not stop login shell group");
                }
            }
        }
    }

    fn terminate_and_reap(&mut self) {
        self.kill_group();
        drop(self.child.wait());
        self.armed = false;
    }

    fn wait_for_exit_or_kill(&mut self, timeout: Duration, clock: &dyn ClockPort) {
        let deadline_ms = clock
            .now_monotonic_ms()
            .as_u64()
            .saturating_add(timeout.as_millis() as u64);
        loop {
            match self.child.try_wait() {
                Ok(Some(_)) => {
                    // The shell exited on its own; leave any background jobs
                    // started by rc files running.
                    self.armed = false;
                    return;
                }
                Err(_) => {
                    self.terminate_and_reap();
                    return;
                }
                Ok(None) => {
                    let now_ms = clock.now_monotonic_ms().as_u64();
                    if now_ms >= deadline_ms {
                        self.terminate_and_reap();
                        return;
                    }
                    let remaining = Duration::from_millis(deadline_ms - now_ms);
                    std::thread::sleep(Duration::from_millis(10).min(remaining));
                }
            }
        }
    }
}

#[cfg(unix)]
impl Drop for ShellGroupGuard {
    fn drop(&mut self) {
        if self.armed {
            self.kill_group();
            drop(self.child.wait());
            self.armed = false;
        }
    }
}

#[cfg(unix)]
fn run_shell_attempt(
    shell: &str,
    interactive: bool,
    base_env: &BTreeMap<String, String>,
    timeout: Duration,
    clock: &dyn ClockPort,
) -> AttemptOutcome {
    use std::os::unix::process::CommandExt;

    let flag = if interactive { "-ilc" } else { "-lc" };
    let script = probe_script(shell, interactive);
    let mut cmd = Command::new(shell);
    cmd.arg(flag)
        .arg(script)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .process_group(0)
        .env_clear();
    for (k, v) in base_env {
        cmd.env(k, v);
    }
    for (k, v) in PROBE_ENV {
        cmd.env(k, v);
    }
    let child = match cmd.spawn() {
        Ok(c) => c,
        Err(_) => return AttemptOutcome::UnavailableOrFailed,
    };
    let mut guard = ShellGroupGuard { child, armed: true };
    let Some(mut stdout) = guard.child.stdout.take() else {
        guard.terminate_and_reap();
        return AttemptOutcome::UnavailableOrFailed;
    };

    let (tx, rx) = std::sync::mpsc::channel::<Vec<u8>>();
    let reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 8192];
        loop {
            match stdout.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    buf.extend_from_slice(&chunk[..n]);
                    if buf.len() > MAX_OUTPUT_BYTES {
                        break;
                    }
                    if has_complete_output(&buf) {
                        break;
                    }
                }
            }
        }
        drop(tx.send(buf));
    });

    let started_ms = clock.now_monotonic_ms().as_u64();
    let buf = match rx.recv_timeout(timeout) {
        Ok(bytes) => bytes,
        Err(_) => {
            guard.terminate_and_reap();
            // Do not join the reader thread on timeout: a grandchild outside the
            // process group could still hold the stdout pipe open past the deadline.
            return AttemptOutcome::TimedOutOrTooLarge;
        }
    };
    if buf.len() > MAX_OUTPUT_BYTES {
        guard.terminate_and_reap();
        drop(reader.join());
        return AttemptOutcome::TimedOutOrTooLarge;
    }
    let text = String::from_utf8_lossy(&buf);
    match parse_login_shell_env_output(&text) {
        Some(parsed) => {
            let elapsed_ms = clock.now_monotonic_ms().as_u64().saturating_sub(started_ms);
            let remaining = timeout.saturating_sub(Duration::from_millis(elapsed_ms));
            guard.wait_for_exit_or_kill(remaining, clock);
            drop(reader.join());
            AttemptOutcome::Complete(restore_probe_env(parsed, base_env))
        }
        None => {
            guard.terminate_and_reap();
            drop(reader.join());
            AttemptOutcome::UnavailableOrFailed
        }
    }
}

#[cfg(unix)]
fn candidate_shells(base_env: &BTreeMap<String, String>) -> Vec<String> {
    let first = base_env
        .get("SHELL")
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(if cfg!(target_os = "macos") {
            "/bin/zsh"
        } else {
            "/bin/sh"
        });
    let mut shells = vec![first.to_owned()];
    for fallback in FALLBACK_SHELLS {
        if *fallback != first {
            shells.push((*fallback).to_owned());
        }
    }
    shells
}

pub fn probe_login_shell_env_with_shells(
    shells: &[String],
    base_env: &BTreeMap<String, String>,
    timeout: Duration,
    clock: &dyn ClockPort,
) -> Option<BTreeMap<String, String>> {
    if cfg!(windows) || shell_env_disabled(base_env) {
        return None;
    }
    #[cfg(not(unix))]
    {
        drop((shells, timeout, clock));
        None
    }
    #[cfg(unix)]
    {
        let deadline_ms = clock
            .now_monotonic_ms()
            .as_u64()
            .saturating_add(timeout.as_millis() as u64);
        for shell in shells {
            let now_ms = clock.now_monotonic_ms().as_u64();
            if now_ms >= deadline_ms {
                lody_telemetry::tracing::debug!(
                    shell = %shell,
                    timeout_ms = timeout.as_millis() as u64,
                    "login_shell_env.probe_timed_out"
                );
                return None;
            }
            let remaining = Duration::from_millis(deadline_ms - now_ms);
            match run_shell_attempt(
                shell,
                true,
                base_env,
                interactive_attempt_budget(remaining),
                clock,
            ) {
                AttemptOutcome::Complete(env) => return Some(env),
                AttemptOutcome::UnavailableOrFailed => continue,
                AttemptOutcome::TimedOutOrTooLarge => {
                    let fb_now_ms = clock.now_monotonic_ms().as_u64();
                    if fb_now_ms >= deadline_ms {
                        lody_telemetry::tracing::debug!(
                            shell = %shell,
                            timeout_ms = timeout.as_millis() as u64,
                            "login_shell_env.probe_timed_out"
                        );
                        return None;
                    }
                    let fb_remaining = Duration::from_millis(deadline_ms - fb_now_ms);
                    match run_shell_attempt(shell, false, base_env, fb_remaining, clock) {
                        AttemptOutcome::Complete(env) => return Some(env),
                        AttemptOutcome::TimedOutOrTooLarge => {
                            lody_telemetry::tracing::debug!(
                                shell = %shell,
                                "login_shell_env.non_interactive_fallback_timed_out"
                            );
                            return None;
                        }
                        AttemptOutcome::UnavailableOrFailed => continue,
                    }
                }
            }
        }
        None
    }
}

pub fn probe_login_shell_env(
    base_env: &BTreeMap<String, String>,
    timeout: Duration,
    clock: &dyn ClockPort,
) -> Option<BTreeMap<String, String>> {
    #[cfg(unix)]
    {
        let shells = candidate_shells(base_env);
        probe_login_shell_env_with_shells(&shells, base_env, timeout, clock)
    }
    #[cfg(not(unix))]
    {
        drop((base_env, timeout, clock));
        None
    }
}

#[derive(Default)]
enum CacheState {
    #[default]
    Idle,
    Running,
    Done(Option<BTreeMap<String, String>>),
}

#[derive(Default)]
struct CacheInner {
    state: Mutex<CacheState>,
    clock: Mutex<Option<Arc<dyn ClockPort>>>,
    cvar: Condvar,
}

/// Process-owned background login-shell cache. Startup calls `warmup_with`
/// without blocking; agent launches wait at most `wait_timeout`.
#[derive(Clone, Default)]
pub struct LoginShellEnvCache {
    inner: Arc<CacheInner>,
}

impl LoginShellEnvCache {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn warmup_with<F>(&self, probe: F)
    where
        F: FnOnce() -> Option<BTreeMap<String, String>> + Send + 'static,
    {
        let mut guard = self.inner.state.lock();
        if !matches!(*guard, CacheState::Idle) {
            return;
        }
        *guard = CacheState::Running;
        drop(guard);
        let inner = Arc::clone(&self.inner);
        std::thread::spawn(move || {
            let result = probe();
            let count = result.as_ref().map_or(0, BTreeMap::len);
            lody_telemetry::tracing::debug!(key_count = count, "login_shell_env.warmed");
            let mut guard = inner.state.lock();
            *guard = CacheState::Done(result);
            inner.cvar.notify_all();
        });
    }

    /// Returns immediately when `Idle`, returns the cached overlay when `Done`,
    /// or waits up to `timeout` when `Running`.
    pub fn get_if_warmed(&self, timeout: Duration) -> Option<BTreeMap<String, String>> {
        let mut guard = self.inner.state.lock();
        match &*guard {
            CacheState::Idle => None,
            CacheState::Done(val) => val.clone(),
            CacheState::Running => {
                let clock = self.inner.clock.lock().clone();
                let deadline_ms = clock.as_ref().map(|c| {
                    c.now_monotonic_ms()
                        .as_u64()
                        .saturating_add(timeout.as_millis() as u64)
                });
                while matches!(*guard, CacheState::Running) {
                    let wait_dur = match (&clock, deadline_ms) {
                        (Some(c), Some(dl)) => {
                            let now = c.now_monotonic_ms().as_u64();
                            if now >= dl {
                                break;
                            }
                            Duration::from_millis(dl - now)
                        }
                        _ => timeout,
                    };
                    let wait = self.inner.cvar.wait_for(&mut guard, wait_dur);
                    if wait.timed_out() {
                        break;
                    }
                }
                match &*guard {
                    CacheState::Done(val) => val.clone(),
                    CacheState::Idle | CacheState::Running => None,
                }
            }
        }
    }
}

fn global_cache() -> &'static LoginShellEnvCache {
    static CACHE: OnceLock<LoginShellEnvCache> = OnceLock::new();
    CACHE.get_or_init(LoginShellEnvCache::new)
}

/// Starts probing the user's login shell on a background thread. No-op on
/// Windows, when `LODY_DISABLE_SHELL_ENV=1`, or if already warmed.
pub fn warmup_login_shell_env(base_env: BTreeMap<String, String>, clock: Arc<dyn ClockPort>) {
    if cfg!(windows) || shell_env_disabled(&base_env) {
        return;
    }
    let cache = global_cache();
    *cache.inner.clock.lock() = Some(Arc::clone(&clock));
    cache.warmup_with(move || {
        probe_login_shell_env(&base_env, DEFAULT_PROBE_TIMEOUT, clock.as_ref())
    });
}

/// Returns the cached login-shell environment if `warmup_login_shell_env` was
/// called, waiting up to `DEFAULT_WAIT_TIMEOUT` (3s) when still in flight.
pub fn get_cached_login_shell_env() -> Option<BTreeMap<String, String>> {
    if cfg!(windows) {
        return None;
    }
    global_cache().get_if_warmed(DEFAULT_WAIT_TIMEOUT)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::fs;
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;
    #[cfg(unix)]
    use tempfile::TempDir;

    #[cfg(unix)]
    struct TestClock(std::time::Instant);

    #[cfg(unix)]
    impl TestClock {
        #[expect(
            clippy::disallowed_methods,
            reason = "test drives real OS shell child timeouts against monotonic elapsed time"
        )]
        fn new() -> Self {
            Self(std::time::Instant::now())
        }
    }

    #[cfg(unix)]
    impl ClockPort for TestClock {
        fn now_epoch_ms(&self) -> lody_ports::EpochMs {
            lody_ports::EpochMs(0)
        }
        fn now_monotonic_ms(&self) -> lody_ports::MonotonicMs {
            lody_ports::MonotonicMs(self.0.elapsed().as_millis() as u64)
        }
        fn now_iso_utc(&self) -> String {
            "1970-01-01T00:00:00Z".to_owned()
        }
    }

    #[cfg(unix)]
    fn write_script(dir: &TempDir, name: &str, body: &str) -> String {
        let path = dir.path().join(name);
        fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        let mut perms = fs::metadata(&path).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&path, perms).unwrap();
        path.to_string_lossy().into_owned()
    }

    #[test]
    fn parses_nul_output_ignores_rc_noise_and_restores_probe_env() {
        let raw = format!(
            "noisy banner\n{DELIMITER}FOO=bar\0PATH=/opt/homebrew/bin:/usr/bin\0LODY_SHELL_ENV_PROBE=1\0DISABLE_AUTO_UPDATE=true\0{DELIMITER}\ntrailing"
        );
        let parsed = parse_login_shell_env_output(&raw).expect("parsed");
        let mut base = BTreeMap::new();
        base.insert("DISABLE_AUTO_UPDATE".to_owned(), "false".to_owned());
        let restored = restore_probe_env(parsed, &base);
        assert_eq!(restored.get("FOO").map(String::as_str), Some("bar"));
        assert_eq!(
            restored.get("PATH").map(String::as_str),
            Some("/opt/homebrew/bin:/usr/bin")
        );
        assert!(!restored.contains_key("LODY_SHELL_ENV_PROBE"));
        assert_eq!(
            restored.get("DISABLE_AUTO_UPDATE").map(String::as_str),
            Some("false")
        );
    }

    #[cfg(unix)]
    #[test]
    fn probe_falls_back_from_hanging_interactive_shell_to_non_interactive() {
        let tmp = TempDir::new().unwrap();
        let fake_shell = write_script(
            &tmp,
            "fake-sh",
            r#"
if [ "$1" = "-ilc" ]; then
  exec sleep 5
fi
printf '%s' '_LODY_SHELL_ENV_DELIMITER_'
printf 'FROM_SHELL=yes\0PATH=/custom/bin:/usr/bin\0'
printf '%s' '_LODY_SHELL_ENV_DELIMITER_'
"#,
        );
        let base = BTreeMap::new();
        let clock = TestClock::new();
        let env = probe_login_shell_env_with_shells(
            &[fake_shell],
            &base,
            Duration::from_millis(600),
            &clock,
        )
        .expect("fallback should succeed");
        assert_eq!(env.get("FROM_SHELL").map(String::as_str), Some("yes"));
        assert_eq!(
            env.get("PATH").map(String::as_str),
            Some("/custom/bin:/usr/bin")
        );
    }

    #[cfg(unix)]
    #[test]
    fn disabled_env_skips_probe_and_cache_returns_none_before_warmup() {
        let tmp = TempDir::new().unwrap();
        let marker = tmp.path().join("ran");
        let marker_str = marker.to_string_lossy().into_owned();
        let fake_shell = write_script(&tmp, "should-not-run", &format!("touch '{marker_str}'"));
        let mut base = BTreeMap::new();
        base.insert("LODY_DISABLE_SHELL_ENV".to_owned(), "1".to_owned());
        let clock = TestClock::new();
        assert!(
            probe_login_shell_env_with_shells(&[fake_shell], &base, Duration::from_secs(1), &clock)
                .is_none()
        );
        assert!(!marker.exists());

        let cache = LoginShellEnvCache::new();
        assert!(cache.get_if_warmed(Duration::from_secs(1)).is_none());
        let mut expected = BTreeMap::new();
        expected.insert("MY_KEY".to_owned(), "my_val".to_owned());
        let expected_clone = expected.clone();
        cache.warmup_with(move || Some(expected_clone));
        assert_eq!(cache.get_if_warmed(Duration::from_secs(2)), Some(expected));
    }

    #[cfg(unix)]
    #[test]
    #[expect(
        clippy::disallowed_methods,
        reason = "polls real OS process exit after SIGKILL timeout cleanup"
    )]
    fn timeout_kills_shell_process_group_including_grandchildren() {
        let tmp = TempDir::new().unwrap();
        let grandchild_pid_file = tmp.path().join("grandchild.pid");
        let pid_path = grandchild_pid_file.to_string_lossy().into_owned();
        let fake_shell = write_script(
            &tmp,
            "hanging-with-child",
            &format!(
                r#"
sleep 30 &
echo $! > '{pid_path}'
wait
"#
            ),
        );
        let base = BTreeMap::new();
        let clock = TestClock::new();
        let outcome =
            run_shell_attempt(&fake_shell, true, &base, Duration::from_millis(400), &clock);
        assert!(matches!(outcome, AttemptOutcome::TimedOutOrTooLarge));
        let pid_raw: i32 = fs::read_to_string(&grandchild_pid_file)
            .expect("grandchild pid file written")
            .trim()
            .parse()
            .expect("numeric pid");
        let pid = rustix::process::Pid::from_raw(pid_raw).expect("positive pid");
        // Reaping is async in the kernel after SIGKILL; poll briefly instead of sleeping blindly.
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        let mut alive = true;
        while std::time::Instant::now() < deadline {
            if rustix::process::test_kill_process(pid).is_err() {
                alive = false;
                break;
            }
            std::thread::yield_now();
        }
        if alive {
            rustix::process::kill_process(pid, rustix::process::Signal::KILL)
                .expect("stop leaked background process");
        }
        assert!(
            !alive,
            "grandchild process {pid_raw} survived login_shell_env timeout"
        );
    }

    #[cfg(unix)]
    #[test]
    fn success_leaves_rc_background_process_alive() {
        let tmp = TempDir::new().unwrap();
        let bg_pid_file = tmp.path().join("bg.pid");
        let pid_path = bg_pid_file.to_string_lossy().into_owned();
        let fake_shell = write_script(
            &tmp,
            "rc-bg-daemon",
            &format!(
                r#"
sleep 30 </dev/null >/dev/null 2>&1 &
echo $! > '{pid_path}'
printf '%s' '_LODY_SHELL_ENV_DELIMITER_'
printf 'FROM_SHELL=alive\0PATH=/custom/bin:/usr/bin\0'
printf '%s' '_LODY_SHELL_ENV_DELIMITER_'
exit 0
"#
            ),
        );
        let base = BTreeMap::new();
        let clock = TestClock::new();
        let outcome = run_shell_attempt(&fake_shell, true, &base, Duration::from_secs(2), &clock);
        let AttemptOutcome::Complete(env) = outcome else {
            panic!("expected Complete outcome");
        };
        assert_eq!(env.get("FROM_SHELL").map(String::as_str), Some("alive"));
        let pid_raw: i32 = fs::read_to_string(&bg_pid_file)
            .expect("background pid file written")
            .trim()
            .parse()
            .expect("numeric pid");
        let pid = rustix::process::Pid::from_raw(pid_raw).expect("positive pid");
        let alive = rustix::process::test_kill_process(pid).is_ok();
        let stopped = rustix::process::kill_process(pid, rustix::process::Signal::KILL);
        assert!(
            alive,
            "background process {pid_raw} started by rc file was killed after successful probe"
        );
        stopped.expect("stop background process");
    }
}
