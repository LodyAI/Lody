#![cfg(unix)]

use lody_entry::{DaemonRunMetadata, load_runner_state, probe_live_daemon};
use lody_ports::ClockPort;
use lody_runtime::SystemClock;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::time::Duration;

const LODY_BIN: &str = env!("CARGO_BIN_EXE_lody");

struct DaemonGuard {
    data_dir: PathBuf,
    home_dir: PathBuf,
}

impl DaemonGuard {
    fn new(temp: &tempfile::TempDir) -> Self {
        let data_dir = temp.path().join("data");
        let home_dir = temp.path().join("home");
        std::fs::create_dir_all(&data_dir).expect("create data dir");
        std::fs::create_dir_all(&home_dir).expect("create home dir");
        Self { data_dir, home_dir }
    }

    #[allow(clippy::disallowed_methods)]
    fn cmd(&self, args: &[&str]) -> Output {
        let mut cmd = Command::new(LODY_BIN);
        for (k, _) in std::env::vars_os() {
            if let Some(s) = k.to_str()
                && s.starts_with("LODY_")
            {
                cmd.env_remove(s);
            }
        }
        cmd.args(args)
            .env("LODY_DATA_DIR", &self.data_dir)
            .env("HOME", &self.home_dir)
            .output()
            .expect("run lody binary")
    }

    fn start(&self) -> Output {
        self.cmd(&["daemon", "start", "--skip-auth-check"])
    }

    fn stop(&self) -> Output {
        self.cmd(&["daemon", "stop"])
    }

    fn status_json(&self) -> Value {
        let out = self.cmd(&["daemon", "status", "--json"]);
        assert!(
            out.status.success(),
            "daemon status failed: stderr={}",
            String::from_utf8_lossy(&out.stderr)
        );
        serde_json::from_slice(&out.stdout).expect("parse status json")
    }
}

impl Drop for DaemonGuard {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}

fn pid_alive(pid: u32) -> bool {
    Command::new("kill")
        .args(["-0", &pid.to_string()])
        .status()
        .is_ok_and(|s| s.success())
}

fn kill_pid(pid: u32, signal: &str) {
    let status = Command::new("kill")
        .args([signal, &pid.to_string()])
        .status()
        .expect("invoke kill");
    assert!(status.success(), "kill {signal} {pid} failed");
}

fn wait_until(label: &str, timeout: Duration, mut cond: impl FnMut() -> bool) {
    let clock = SystemClock::new();
    let started = clock.now_monotonic_ms();
    let timeout_ms = u64::try_from(timeout.as_millis()).unwrap_or(u64::MAX);
    while clock.now_monotonic_ms().elapsed_since(started) < timeout_ms {
        if cond() {
            return;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    panic!("timed out waiting for {label}");
}

fn wait_for_restarted_daemon(data_dir: &Path, old_pid: u32) -> DaemonRunMetadata {
    let clock = SystemClock::new();
    let started = clock.now_monotonic_ms();
    while clock.now_monotonic_ms().elapsed_since(started) < 15_000 {
        if let Some(meta) = probe_live_daemon(data_dir)
            && meta.pid != old_pid
        {
            return meta;
        }
        std::thread::sleep(Duration::from_millis(30));
    }
    panic!("timed out waiting for runner to restart daemon after crash of pid {old_pid}");
}

#[test]
fn daemon_start_launches_runner_dedupes_restarts_after_crash_and_stop_stops_both() {
    let temp = tempfile::tempdir().expect("tempdir");
    let guard = DaemonGuard::new(&temp);

    // 1. Start launches a real daemon runner supervising the daemon child.
    let start = guard.start();
    assert!(
        start.status.success(),
        "daemon start failed: stderr={}",
        String::from_utf8_lossy(&start.stderr)
    );
    let meta = probe_live_daemon(&guard.data_dir).expect("live daemon after start");
    let state = load_runner_state(&guard.data_dir)
        .expect("read runner state")
        .expect("daemon start must create runner-state.json");
    let runner_pid = state
        .supervisor_pid
        .expect("runner-state.json must record supervisor_pid");
    assert!(
        pid_alive(runner_pid),
        "runner pid {runner_pid} must be alive"
    );
    assert_ne!(
        runner_pid, meta.pid,
        "runner and daemon child must be distinct processes"
    );

    // Version parity: lody --version matches run/daemon.json and runner-state.json.
    let ver_out = guard.cmd(&["--version"]);
    assert!(ver_out.status.success());
    let printed_version = String::from_utf8_lossy(&ver_out.stdout)
        .trim()
        .strip_prefix("lody ")
        .expect("lody --version prefix")
        .to_string();
    assert_eq!(meta.version, printed_version);
    assert_eq!(state.current_release.version, printed_version);

    // 2. Second `daemon start` keeps the same runner and child (no duplicate runner).
    let start_again = guard.start();
    assert!(
        start_again.status.success(),
        "second daemon start failed: stderr={}",
        String::from_utf8_lossy(&start_again.stderr)
    );
    let meta_after = probe_live_daemon(&guard.data_dir).expect("live daemon after second start");
    let state_after = load_runner_state(&guard.data_dir)
        .expect("read runner state")
        .expect("runner state exists");
    assert_eq!(meta_after.pid, meta.pid);
    assert_eq!(state_after.supervisor_pid, Some(runner_pid));

    // 3. Crash recovery: SIGKILL child -> runner restarts a new child -> status reports live.
    kill_pid(meta.pid, "-KILL");
    let restarted = wait_for_restarted_daemon(&guard.data_dir, meta.pid);
    assert_ne!(restarted.pid, meta.pid);
    assert!(
        pid_alive(runner_pid),
        "runner must remain alive across child crash"
    );
    let status = guard.status_json();
    assert_eq!(status["running"], true);
    assert_eq!(status["pid"], restarted.pid);

    // 4. `daemon stop` stops BOTH the child and the runner.
    let stop = guard.stop();
    assert!(
        stop.status.success(),
        "daemon stop failed: stderr={}",
        String::from_utf8_lossy(&stop.stderr)
    );
    assert!(
        probe_live_daemon(&guard.data_dir).is_none(),
        "daemon child must be stopped"
    );
    wait_until("runner exit", Duration::from_secs(5), || {
        !pid_alive(runner_pid)
    });
    let stopped_state = load_runner_state(&guard.data_dir)
        .expect("read runner state")
        .expect("runner state persists");
    assert_eq!(stopped_state.supervisor_pid, None);
}

fn spawn_detached_sleeper() -> u32 {
    let out = Command::new("sh")
        .args(["-c", "sleep 60 >/dev/null 2>&1 & echo $!"])
        .output()
        .expect("spawn detached sleeper");
    assert!(out.status.success());
    let pid: u32 = String::from_utf8_lossy(&out.stdout)
        .trim()
        .parse()
        .expect("parse sleeper pid");
    assert!(pid_alive(pid));
    pid
}

struct KillOnDrop(u32);
impl Drop for KillOnDrop {
    fn drop(&mut self) {
        if pid_alive(self.0) {
            drop(
                Command::new("kill")
                    .args(["-KILL", &self.0.to_string()])
                    .status(),
            );
        }
    }
}

#[test]
fn unrelated_live_pid_in_runner_state_does_not_block_start_or_get_killed_by_stop() {
    use lody_entry::{ReleaseSpec, RunnerStateRecord, save_runner_state};

    let temp = tempfile::tempdir().expect("tempdir");
    let guard = DaemonGuard::new(&temp);
    let unrelated_pid = spawn_detached_sleeper();
    let _cleanup = KillOnDrop(unrelated_pid);

    let release = ReleaseSpec {
        version: "0.121.0".to_string(),
        executable_path: PathBuf::from(LODY_BIN),
        sha256_hex: "0".repeat(64),
    };
    save_runner_state(
        &guard.data_dir,
        &RunnerStateRecord {
            current_release: release.clone(),
            last_healthy_release: Some(release),
            pending_upgrade: None,
            last_outcome: None,
            supervisor_pid: Some(unrelated_pid),
            paired_workspace: None,
            release_state: None,
        },
    )
    .expect("seed stale runner state pointing at unrelated live pid");

    let start = guard.start();
    assert!(
        start.status.success(),
        "stale supervisor_pid without lock must not block daemon start: stderr={}",
        String::from_utf8_lossy(&start.stderr)
    );
    assert!(
        pid_alive(unrelated_pid),
        "unrelated process must survive daemon start"
    );

    let stop = guard.stop();
    assert!(
        stop.status.success(),
        "daemon stop must succeed: stderr={}",
        String::from_utf8_lossy(&stop.stderr)
    );
    assert!(
        pid_alive(unrelated_pid),
        "unrelated process must survive daemon stop"
    );
}

#[test]
fn daemon_stop_clears_stale_record_and_stops_real_runner_in_backoff() {
    let temp = tempfile::tempdir().expect("tempdir");
    let guard = DaemonGuard::new(&temp);
    let run_dir = guard.data_dir.join("run");
    std::fs::create_dir_all(&run_dir).expect("create run dir");

    // Force the real `lody daemon run` child to exit 1 immediately (EISDIR on `app-server.lock`)
    // so the real `lody daemon runner` enters crash backoff (1s, 2s, 4s...) without fake scripts.
    let app_server_lock = guard.data_dir.join("app-server.lock");
    std::fs::create_dir_all(&app_server_lock).expect("make app-server.lock a directory");

    // Spawn a real detached `lody daemon runner` process.
    let mut runner_cmd = Command::new("sh");
    runner_cmd.args([
        "-c",
        &format!(
            "LODY_DATA_DIR=\"{}\" HOME=\"{}\" \"{}\" daemon runner >/dev/null 2>&1 & echo $!",
            guard.data_dir.display(),
            guard.home_dir.display(),
            LODY_BIN
        ),
    ]);
    let runner_out = runner_cmd.output().expect("spawn detached runner");
    assert!(runner_out.status.success());
    let runner_pid: u32 = String::from_utf8_lossy(&runner_out.stdout)
        .trim()
        .parse()
        .expect("parse runner pid");
    let _cleanup = KillOnDrop(runner_pid);

    wait_until("runner holds lock", Duration::from_secs(5), || {
        lody_entry::live_runner_pid(&guard.data_dir) == Some(runner_pid)
    });
    // Wait briefly so the child fails startup and the runner settles into crash backoff.
    std::thread::sleep(Duration::from_millis(400));
    assert_eq!(
        lody_entry::live_runner_pid(&guard.data_dir),
        Some(runner_pid)
    );
    assert!(lody_entry::probe_live_daemon(&guard.data_dir).is_none());

    // Write a stale `daemon.json` pointing to a dead PID to simulate the crashed child.
    let dead_meta = DaemonRunMetadata {
        pid: i32::MAX as u32 - 1,
        socket_path: run_dir.join("p.sock").to_string_lossy().into_owned(),
        control_socket_path: run_dir.join("c.sock").to_string_lossy().into_owned(),
        version: "0.121.0".to_string(),
        started_at: "2026-12-23T00:00:00Z".to_string(),
        token: Some("synthetic-token".to_string()),
        data_plane_socket_path: None,
        terminal_socket_path: None,
        paired_workspace: None,
    };
    std::fs::write(
        DaemonRunMetadata::file_path(&guard.data_dir),
        serde_json::to_vec(&dead_meta).expect("encode dead meta"),
    )
    .expect("write dead daemon.json");

    let stop = guard.stop();
    assert!(
        stop.status.success(),
        "daemon stop must succeed: stderr={}",
        String::from_utf8_lossy(&stop.stderr)
    );
    assert!(!DaemonRunMetadata::file_path(&guard.data_dir).exists());
    wait_until("real runner exit", Duration::from_secs(5), || {
        !pid_alive(runner_pid)
    });
    assert_eq!(lody_entry::live_runner_pid(&guard.data_dir), None);
}

#[test]
fn sigkill_runner_releases_lock_and_next_start_stop_behave_sensibly() {
    let temp = tempfile::tempdir().expect("tempdir");
    let guard = DaemonGuard::new(&temp);

    let start = guard.start();
    assert!(
        start.status.success(),
        "daemon start failed: stderr={}",
        String::from_utf8_lossy(&start.stderr)
    );
    let meta = probe_live_daemon(&guard.data_dir).expect("live daemon child");
    let runner_pid = lody_entry::live_runner_pid(&guard.data_dir).expect("live runner pid");

    kill_pid(runner_pid, "-KILL");
    wait_until("killed runner exit", Duration::from_secs(5), || {
        !pid_alive(runner_pid)
    });

    // The daemon child must still be alive and must NOT have inherited the runner lock.
    assert!(
        pid_alive(meta.pid),
        "daemon child must survive runner SIGKILL"
    );
    assert_eq!(
        lody_entry::live_runner_pid(&guard.data_dir),
        None,
        "runner lock must be released when runner dies even while child is alive"
    );

    // Next `daemon start` sees the live child and succeeds without error or spawning a rival.
    let start_again = guard.start();
    assert!(
        start_again.status.success(),
        "daemon start with live orphan child must succeed: stderr={}",
        String::from_utf8_lossy(&start_again.stderr)
    );
    assert_eq!(
        probe_live_daemon(&guard.data_dir)
            .expect("child still live")
            .pid,
        meta.pid
    );

    // Next `daemon stop` stops the orphan child cleanly.
    let stop = guard.stop();
    assert!(
        stop.status.success(),
        "daemon stop must stop orphan child: stderr={}",
        String::from_utf8_lossy(&stop.stderr)
    );
    assert!(probe_live_daemon(&guard.data_dir).is_none());
}

#[test]
fn real_runner_respawns_on_exit_42_and_refreshes_overwritten_binary() {
    use lody_entry::{
        ReleaseSpec, RunnerStateRecord, compute_file_sha256_hex, run_daemon_runner_foreground,
        save_runner_state,
    };
    use std::os::unix::fs::PermissionsExt;

    let temp = tempfile::tempdir().expect("tempdir");
    let data_dir = temp.path().join("data");
    std::fs::create_dir_all(&data_dir).expect("data dir");
    let count_file = temp.path().join("count");
    let script = temp.path().join("fake-lody.sh");
    // First invocation exits 42 (remote restart); second verifies supervision env and exits 0.
    std::fs::write(
        &script,
        format!(
            "#!/bin/sh\nn=0\n[ -f \"{cf}\" ] && n=$(cat \"{cf}\")\nn=$((n + 1))\necho \"$n\" > \"{cf}\"\nif [ \"$n\" -eq 1 ]; then\n  [ \"$LODY_DAEMON_SUPERVISED\" = \"1\" ] || exit 9\n  [ \"$LODY_SUPERVISOR_CONTRACT\" = \"3\" ] || exit 9\n  [ -z \"${{LODY_ELECTRON_BOOTSTRAP:-}}\" ] || exit 9\n  exit 42\nfi\nexit 0\n",
            cf = count_file.display()
        ),
    )
    .expect("write script");
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).expect("chmod");

    // Seed stale runner-state.json at the same executable_path (simulating manual install.sh rerun).
    let stale_release = ReleaseSpec {
        version: "0.0.1-old".to_string(),
        executable_path: script.clone(),
        sha256_hex: "f".repeat(64),
    };
    save_runner_state(
        &data_dir,
        &RunnerStateRecord {
            current_release: stale_release.clone(),
            last_healthy_release: Some(stale_release),
            pending_upgrade: None,
            last_outcome: None,
            supervisor_pid: None,
            paired_workspace: None,
            release_state: None,
        },
    )
    .expect("seed stale state");

    let clock = SystemClock::new();
    run_daemon_runner_foreground(&data_dir, &script, "0.121.0-nightly.9", &clock, None, None)
        .expect("runner exits cleanly after exit 42 respawn and clean exit 0");

    let count = std::fs::read_to_string(&count_file).expect("read count");
    assert_eq!(
        count.trim(),
        "2",
        "runner must respawn immediately after exit 42"
    );
    let state = load_runner_state(&data_dir)
        .expect("load state")
        .expect("state exists");
    let expected_sha = compute_file_sha256_hex(&script).expect("script sha256");
    assert_eq!(state.current_release.version, "0.121.0-nightly.9");
    assert_eq!(state.current_release.sha256_hex, expected_sha);
    assert_eq!(
        state
            .last_healthy_release
            .as_ref()
            .map(|r| r.sha256_hex.as_str()),
        Some(expected_sha.as_str())
    );
    assert_eq!(state.supervisor_pid, None);
}

#[test]
fn upgrade_replaces_stable_bin_on_apply_leaves_it_on_rollback_and_prunes() {
    use lody_entry::{
        PendingUpgradeOp, ReleaseSpec, RunnerLaunchConfig, RunnerStateRecord, SwitchPolicy,
        UpgradeOutcomeKind, compute_file_sha256_hex, execute_managed_upgrade_step,
        load_runner_state, save_runner_state,
    };
    use std::os::unix::fs::PermissionsExt;
    use std::time::Duration;

    let temp = tempfile::tempdir().expect("tempdir");
    let data_dir = temp.path().join("data");
    let rust_bin_dir = data_dir.join("rust").join("bin");
    let releases_dir = data_dir.join("rust").join("releases");
    let old_dir = releases_dir.join("old-release");
    let new_dir = releases_dir.join("new-release");
    let bad_dir = releases_dir.join("bad-release");
    for d in [&rust_bin_dir, &old_dir, &new_dir, &bad_dir] {
        std::fs::create_dir_all(d).expect("mkdir");
    }

    let stable_bin = rust_bin_dir.join("lody");
    let real_bin = env!("CARGO_BIN_EXE_lody");
    std::fs::copy(real_bin, &stable_bin).expect("copy v1 to stable bin");
    std::fs::set_permissions(&stable_bin, std::fs::Permissions::from_mode(0o755)).expect("chmod");

    let old_bin = old_dir.join("lody");
    std::fs::write(&old_bin, b"#!/bin/sh\nexit 1\n").expect("write old");
    std::fs::set_permissions(&old_bin, std::fs::Permissions::from_mode(0o755)).expect("chmod");

    let new_bin = new_dir.join("lody");
    std::fs::copy(real_bin, &new_bin).expect("copy v2 to releases");
    std::fs::set_permissions(&new_bin, std::fs::Permissions::from_mode(0o755)).expect("chmod");

    let bad_bin = bad_dir.join("lody");
    std::fs::write(&bad_bin, b"#!/bin/sh\nexit 1\n").expect("write bad");
    std::fs::set_permissions(&bad_bin, std::fs::Permissions::from_mode(0o755)).expect("chmod");

    let v1_sha = compute_file_sha256_hex(&stable_bin).expect("v1 sha");
    let v2_sha = compute_file_sha256_hex(&new_bin).expect("v2 sha");
    let bad_sha = compute_file_sha256_hex(&bad_bin).expect("bad sha");
    let version = env!("CARGO_PKG_VERSION").to_string();

    let v1_spec = ReleaseSpec {
        version: version.clone(),
        executable_path: stable_bin.clone(),
        sha256_hex: v1_sha.clone(),
    };
    let mut state = RunnerStateRecord {
        current_release: v1_spec.clone(),
        last_healthy_release: Some(v1_spec),
        pending_upgrade: None,
        last_outcome: None,
        supervisor_pid: None,
        paired_workspace: None,
        release_state: None,
    };
    save_runner_state(&data_dir, &state).expect("seed state");

    let cfg = RunnerLaunchConfig {
        data_dir: data_dir.clone(),
        extra_args: Vec::new(),
        extra_env: vec![
            ("LODY_DATA_DIR".to_string(), data_dir.display().to_string()),
            ("HOME".to_string(), temp.path().display().to_string()),
            ("LODY_MCP_HTTP_DISABLED".to_string(), "1".to_string()),
            ("LODY_DAEMON_SUPERVISED".to_string(), "1".to_string()),
            ("LODY_SUPERVISOR_CONTRACT".to_string(), "3".to_string()),
        ],
        drain_timeout: Duration::from_secs(5),
        health_timeout: Duration::from_secs(10),
        stable_bin_path: Some(stable_bin.clone()),
        releases_dir: Some(releases_dir.clone()),
    };
    let clock = SystemClock::new();
    let mut child = None;

    // 1. Failing candidate rolls back, leaves stable_bin on v1, and prunes bad release dir.
    let rollback = execute_managed_upgrade_step(
        &cfg,
        &mut state,
        &mut child,
        PendingUpgradeOp {
            operation_id: "op-rollback".to_string(),
            candidate: ReleaseSpec {
                version: version.clone(),
                executable_path: bad_bin,
                sha256_hex: bad_sha,
            },
            switch_policy: SwitchPolicy::Immediate,
        },
        &clock,
    )
    .expect("rollback step");
    assert_eq!(rollback.outcome, UpgradeOutcomeKind::RolledBack);
    assert_eq!(
        compute_file_sha256_hex(&stable_bin).expect("stable sha after rollback"),
        v1_sha,
        "rollback must leave rust/bin/lody untouched"
    );
    assert!(!bad_dir.exists(), "failed candidate dir should be pruned");

    // Recreate old/new release dirs now (step 1's rollback pruned unreferenced dirs as expected).
    std::fs::create_dir_all(&old_dir).expect("mkdir old");
    std::fs::write(&old_bin, b"#!/bin/sh\nexit 1\n").expect("write old");
    std::fs::set_permissions(&old_bin, std::fs::Permissions::from_mode(0o755)).expect("chmod");
    std::fs::create_dir_all(&new_dir).expect("mkdir new");
    std::fs::copy(real_bin, &new_bin).expect("copy v2 to releases");
    std::fs::set_permissions(&new_bin, std::fs::Permissions::from_mode(0o755)).expect("chmod");

    // 2. Healthy candidate enters Probation (leaving stable_bin on v1 and old_dir intact)
    //    until finalize_proven_release promotes it to Proven and prunes old_dir.
    let new_spec = ReleaseSpec {
        version,
        executable_path: new_bin.clone(),
        sha256_hex: v2_sha.clone(),
    };
    let applied = execute_managed_upgrade_step(
        &cfg,
        &mut state,
        &mut child,
        PendingUpgradeOp {
            operation_id: "op-apply".to_string(),
            candidate: new_spec.clone(),
            switch_policy: SwitchPolicy::Immediate,
        },
        &clock,
    )
    .expect("apply step");
    assert_eq!(applied.outcome, UpgradeOutcomeKind::Applied);
    assert!(matches!(
        state.release_state,
        Some(lody_entry::ReleaseState::Probation { short_exits: 0, .. })
    ));
    assert_eq!(
        compute_file_sha256_hex(&stable_bin).expect("stable sha during probation"),
        v1_sha,
        "probation upgrade must leave rust/bin/lody on previous version until proven"
    );
    assert!(
        old_dir.exists(),
        "old release dir must stay during probation"
    );

    lody_entry::finalize_proven_release(&cfg, &mut state, &new_spec).expect("promote release");
    assert!(matches!(
        state.release_state,
        Some(lody_entry::ReleaseState::Proven { .. })
    ));
    assert_eq!(
        compute_file_sha256_hex(&stable_bin).expect("stable sha after promotion"),
        v2_sha,
        "proven upgrade must atomically replace rust/bin/lody"
    );
    assert!(new_dir.exists(), "active release dir must be kept");
    assert!(
        !old_dir.exists(),
        "old release dir must be pruned after promotion"
    );
    assert_eq!(
        load_runner_state(&data_dir)
            .expect("load state")
            .expect("state")
            .current_release
            .executable_path,
        new_bin
    );

    if let Some(mut c) = child.take() {
        drop(c.kill());
        drop(c.wait());
    }
    let mut stop_cmd = Command::new(&stable_bin);
    stop_cmd
        .args(["daemon", "stop"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", temp.path());
    drop(stop_cmd.status());
}

#[test]
fn runner_with_no_pending_upgrade_runs_current_exe_after_reinstall() {
    use lody_entry::{ReleaseSpec, RunnerStateRecord, load_runner_state, save_runner_state};
    use std::os::unix::fs::PermissionsExt;

    let temp = tempfile::tempdir().expect("tempdir");
    let data_dir = temp.path().join("data");
    let rust_bin_dir = data_dir.join("rust").join("bin");
    let old_release_dir = data_dir.join("rust").join("releases").join("stale-sha");
    std::fs::create_dir_all(&rust_bin_dir).expect("bin dir");
    std::fs::create_dir_all(&old_release_dir).expect("old release dir");

    let installed_bin = rust_bin_dir.join("lody");
    std::fs::copy(env!("CARGO_BIN_EXE_lody"), &installed_bin).expect("copy lody");
    std::fs::set_permissions(&installed_bin, std::fs::Permissions::from_mode(0o755))
        .expect("chmod");

    // Simulate a previous remote upgrade whose executable lives under rust/releases/<sha>/lody.
    // If the runner wrongly launched it instead of current_exe, this marker would be created.
    let marker = temp.path().join("old-release-launched");
    let old_release_bin = old_release_dir.join("lody");
    std::fs::write(
        &old_release_bin,
        format!("#!/bin/sh\necho ran > \"{}\"\nexit 1\n", marker.display()),
    )
    .expect("write old release sentinel");
    std::fs::set_permissions(&old_release_bin, std::fs::Permissions::from_mode(0o755))
        .expect("chmod sentinel");

    let stale = ReleaseSpec {
        version: "0.0.1-stale".to_string(),
        executable_path: old_release_bin,
        sha256_hex: "a".repeat(64),
    };
    save_runner_state(
        &data_dir,
        &RunnerStateRecord {
            current_release: stale.clone(),
            last_healthy_release: Some(stale),
            pending_upgrade: None,
            last_outcome: None,
            supervisor_pid: None,
            paired_workspace: None,
            release_state: None,
        },
    )
    .expect("seed stale release state");

    let run = |args: &[&str]| {
        #[allow(clippy::disallowed_methods)]
        let path_env = std::env::var_os("PATH").unwrap_or_default();
        let mut cmd = Command::new(&installed_bin);
        cmd.args(args)
            .env_clear()
            .env("PATH", path_env)
            .env("HOME", temp.path())
            .env("LODY_DATA_DIR", &data_dir)
            .env("LODY_MCP_HTTP_DISABLED", "1");
        cmd.output().expect("run installed lody")
    };

    let start = run(&["daemon", "start"]);
    assert!(
        start.status.success(),
        "daemon start failed: {}",
        String::from_utf8_lossy(&start.stderr)
    );
    assert!(
        !marker.exists(),
        "runner must run current_exe (rust/bin/lody) when no upgrade is pending"
    );
    let state = load_runner_state(&data_dir)
        .expect("load state")
        .expect("state exists");
    assert_eq!(state.current_release.executable_path, installed_bin);

    let stop = run(&["daemon", "stop"]);
    assert!(stop.status.success());
}
