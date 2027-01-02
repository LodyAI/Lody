//! One host per installation, proven between the real `lody` binary and the TypeScript lease.
#![cfg(unix)]

use lody_entry::{live_runner_pid, probe_live_daemon};
use lody_ports::ClockPort;
use lody_runtime::SystemClock;
use serde_json::Value;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::Duration;

const LODY_BIN: &str = env!("CARGO_BIN_EXE_lody");
const NODE_LEASE_MODULE: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../../packages/shared/src/node/local-cli-host-lease.cjs"
);
/// Reports the acquisition result, then holds the lease until stdin closes.
const NODE_HOST: &str = "\
const { acquireLocalCliHostLease } = require(process.argv[1]);
acquireLocalCliHostLease({ instanceId: 'node-host', mode: process.argv[2] }).then((result) => {
  console.log(JSON.stringify({ status: result.status, record: result.record ?? result.lease?.record ?? null }));
  if (result.status !== 'acquired') process.exit(0);
  process.stdin.on('end', () => result.lease.close().then(() => process.exit(0))).resume();
});";

struct Installation {
    _temp: tempfile::TempDir,
    data_dir: PathBuf,
    home_dir: PathBuf,
}

impl Installation {
    fn new() -> Self {
        let temp = tempfile::tempdir().expect("tempdir");
        let data_dir = temp.path().join("data");
        let home_dir = temp.path().join("home");
        std::fs::create_dir_all(&data_dir).expect("data dir");
        std::fs::create_dir_all(&home_dir).expect("home dir");
        Self {
            _temp: temp,
            data_dir,
            home_dir,
        }
    }

    #[allow(clippy::disallowed_methods)]
    fn command(&self, program: &str) -> Command {
        let mut command = Command::new(program);
        for (key, _) in std::env::vars_os() {
            if key.to_str().is_some_and(|key| key.starts_with("LODY_")) {
                command.env_remove(key);
            }
        }
        command
            .env("LODY_PLATFORM", "local")
            .env("LODY_DATA_DIR", &self.data_dir)
            .env("HOME", &self.home_dir);
        command
    }

    fn node_host(&self, mode: &str) -> NodeHost {
        let mut child = self
            .command("node")
            .args(["-e", NODE_HOST, NODE_LEASE_MODULE, mode])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("spawn node host");
        let mut line = String::new();
        BufReader::new(child.stdout.take().expect("node stdout"))
            .read_line(&mut line)
            .expect("read node result");
        NodeHost {
            result: serde_json::from_str(&line).expect("node result json"),
            child,
        }
    }

    fn stop_rust(&self) {
        drop(self.command(LODY_BIN).args(["daemon", "stop"]).output());
    }
}

impl Drop for Installation {
    fn drop(&mut self) {
        self.stop_rust();
    }
}

struct NodeHost {
    result: Value,
    child: Child,
}

impl NodeHost {
    fn holds_lease(&self) -> bool {
        self.result["status"] == "acquired"
    }

    fn pid(&self) -> u32 {
        self.child.id()
    }
}

impl Drop for NodeHost {
    fn drop(&mut self) {
        drop(self.child.stdin.take());
        drop(self.child.wait());
    }
}

fn wait_until(label: &str, mut condition: impl FnMut() -> bool) {
    let clock = SystemClock::new();
    let started = clock.now_monotonic_ms();
    while clock.now_monotonic_ms().elapsed_since(started) < 15_000 {
        if condition() {
            return;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    panic!("timed out waiting for {label}");
}

fn kill_now(pid: u32) {
    let status = Command::new("kill")
        .args(["-9", &pid.to_string()])
        .status()
        .expect("invoke kill");
    assert!(status.success());
}

#[test]
fn every_rust_start_is_refused_while_a_typescript_host_runs() {
    let installation = Installation::new();
    let node = installation.node_host("daemon");
    assert!(node.holds_lease(), "{}", node.result);

    for args in [
        &["start"][..],
        &["daemon", "runner"],
        &["daemon", "start", "--skip-auth-check"],
    ] {
        let output = installation
            .command(LODY_BIN)
            .args(args)
            .output()
            .expect("run lody");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(!output.status.success(), "{args:?} must be refused");
        assert!(
            stderr.contains(&format!("(PID {})", node.pid())),
            "{args:?} must name the owner: {stderr}"
        );
    }
    assert!(probe_live_daemon(&installation.data_dir).is_none());

    drop(node);
    let start = installation
        .command(LODY_BIN)
        .args(["daemon", "start", "--skip-auth-check"])
        .output()
        .expect("run lody");
    assert!(
        start.status.success(),
        "{}",
        String::from_utf8_lossy(&start.stderr)
    );
}

#[test]
fn a_typescript_host_is_refused_until_the_rust_daemon_is_killed() {
    let installation = Installation::new();
    let start = installation
        .command(LODY_BIN)
        .args(["daemon", "start", "--skip-auth-check"])
        .output()
        .expect("run lody");
    assert!(
        start.status.success(),
        "{}",
        String::from_utf8_lossy(&start.stderr)
    );
    let runner = live_runner_pid(&installation.data_dir).expect("runner pid");
    let daemon = probe_live_daemon(&installation.data_dir).expect("daemon");

    let refused = installation.node_host("daemon");
    assert_eq!(refused.result["status"], "occupied");
    assert_eq!(refused.result["record"]["pid"], runner);
    assert_eq!(refused.result["record"]["runtime"], "rust");

    kill_now(runner);
    kill_now(daemon.pid);
    wait_until("killed runner to release the lease", || {
        live_runner_pid(&installation.data_dir).is_none()
    });
    let node = installation.node_host("daemon");
    assert!(node.holds_lease(), "{}", node.result);
}

#[test]
fn simultaneous_starts_leave_exactly_one_host() {
    let installation = Installation::new();
    let mut rust = installation
        .command(LODY_BIN)
        .arg("start")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn lody start");
    let node = installation.node_host("foreground");

    if node.holds_lease() {
        assert!(!rust.wait().expect("lody exit").success());
    } else {
        wait_until("rust daemon", || {
            probe_live_daemon(&installation.data_dir).is_some_and(|meta| meta.pid == rust.id())
        });
        installation.stop_rust();
        assert!(rust.wait().expect("lody exit").success());
    }
}

#[test]
fn the_desktop_app_can_run_the_rust_daemon_under_its_own_lease() {
    let installation = Installation::new();
    let desktop = installation.node_host("electron");
    assert!(desktop.holds_lease(), "{}", desktop.result);

    let mut daemon = installation
        .command(LODY_BIN)
        .arg("start")
        .env("LODY_ELECTRON_BOOTSTRAP", "1")
        .env("LODY_SUPERVISOR_CONTRACT", "3")
        .env("LODY_SUPERVISOR_INSTANCE_ID", "node-host")
        .env("LODY_SUPERVISOR_PID", desktop.pid().to_string())
        .env("LODY_SUPERVISOR_TOKEN", "t".repeat(64))
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn lody start");
    wait_until("desktop-supervised daemon", || {
        probe_live_daemon(&installation.data_dir).is_some_and(|meta| meta.pid == daemon.id())
    });
    installation.stop_rust();
    assert!(daemon.wait().expect("lody exit").success());
}
