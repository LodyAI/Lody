use lody_ports::{
    AcpBinaryInstallOutcome, AcpBinaryProgress, AcpBinaryStatus, AcpRuntimeUpdate, ClockPort,
    IdGeneratorPort, ManagedArtifactSource, PortError, PortErrorKind, PortResult,
    SequentialIdGenerator, VirtualClock, encode_uri_component,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

const COMPLETE_MARKER: &str = ".lody-complete";
const DOWNLOAD_IDLE_TIMEOUT: Duration = Duration::from_secs(60);
const PROGRESS_MIN_INTERVAL_MS: u64 = 400;

const ANTIGRAVITY_MANIFEST_JSON: &str =
    include_str!("../../../../cli/src/agent/antigravity-runtime-manifest.json");
const CODEX_MANIFEST_JSON: &str =
    include_str!("../../../../cli/src/agent/codex-runtime-manifest.json");
const CLAUDE_MANIFEST_JSON: &str =
    include_str!("../../../../cli/src/agent/claude-runtime-manifest.json");
const KIMI_MANIFEST_JSON: &str =
    include_str!("../../../../cli/src/agent/kimi-runtime-manifest.json");
const PI_MANIFEST_JSON: &str = include_str!("../../../../cli/src/agent/pi-runtime-manifest.json");
const GROK_MANIFEST_JSON: &str =
    include_str!("../../../../cli/src/agent/grok-runtime-manifest.json");
const DEVIN_MANIFEST_JSON: &str =
    include_str!("../../../../cli/src/agent/devin-runtime-manifest.json");

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MultiPlatformManifest {
    version: String,
    artifacts: BTreeMap<String, PlatformArtifactEntry>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PlatformArtifactEntry {
    file_name: String,
    sha256: String,
    size: u64,
    #[serde(default)]
    executable_sha256: Option<String>,
    #[serde(default)]
    executable_size: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NodePackageManifest {
    version: String,
    #[serde(default)]
    min_node_version: Option<String>,
    #[serde(default)]
    pi_extensions_protocol_version: Option<u32>,
    artifact: NodePackageArtifactEntry,
}

pub const MANAGED_RUNTIME_NAMES: &[&str] = &[
    "antigravity",
    "pi",
    "codex",
    "claude-code",
    "kimi-code",
    "grok-build",
    "devin",
];

pub fn pi_extensions_supported() -> bool {
    serde_json::from_str::<NodePackageManifest>(PI_MANIFEST_JSON)
        .ok()
        .is_some_and(|manifest| manifest.pi_extensions_protocol_version == Some(1))
}

const PI_SCAN_ENV_KEYS: &[&str] = &[
    "PATH",
    "HOME",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "SystemRoot",
    "SYSTEMROOT",
    "TEMP",
    "TMP",
    "TMPDIR",
    "ELECTRON_RUN_AS_NODE",
];
const PI_PROVIDER_ENV_OVERRIDES: &[&str] = &[
    "HOME",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "PI_CODING_AGENT_DIR",
];
const PI_SCAN_TIMEOUT: Duration = Duration::from_secs(30);
const PI_SCAN_MAX_OUTPUT_BYTES: usize = 2 * 1024 * 1024;

pub(crate) fn discover_managed_pi_extensions(
    registry: &InFlightRegistry,
    source: &ManagedArtifactSource,
    install_root: &Path,
    proxy_url: Option<&str>,
    host_env: &BTreeMap<String, String>,
    provider_env: Option<&BTreeMap<String, String>>,
) -> PortResult<lody_ports::PiExtensionDiscovery> {
    if !pi_extensions_supported() {
        return Err(PortError::new(
            PortErrorKind::CapabilityUnavailable,
            "This Pi runtime does not support extension listing. Update the managed runtime.",
        ));
    }
    let st = query_acp_binary_status(registry, install_root, "pi");
    let target_ver = target_manifest_version_for_agent("pi");
    let pi_cmd = if st.status == "installed"
        && st.command.is_some()
        && target_ver
            .as_deref()
            .is_none_or(|tv| st.version.as_deref() == Some(tv))
    {
        st.command.unwrap_or_default()
    } else {
        let noop = |_p: AcpBinaryProgress| {};
        let installed =
            install_acp_binary_deduped(registry, source, install_root, proxy_url, "pi", &noop);
        if !installed.success {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                installed
                    .error
                    .unwrap_or_else(|| "Failed to prepare managed Pi runtime.".to_string()),
            ));
        }
        installed.command.ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "Managed Pi runtime command is missing after install.",
            )
        })?
    };

    let mut cmd = Command::new("node");
    cmd.args([pi_cmd.as_str(), "--list-extensions"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .env_clear();
    for key in PI_SCAN_ENV_KEYS {
        if let Some(val) = host_env.get(*key) {
            cmd.env(key, val);
        }
    }
    if let Some(val) = host_env.get("PI_CODING_AGENT_DIR") {
        cmd.env("PI_CODING_AGENT_DIR", val);
    }
    if let Some(p_env) = provider_env {
        for key in PI_PROVIDER_ENV_OVERRIDES {
            if let Some(val) = p_env.get(*key) {
                cmd.env(key, val);
            }
        }
    }
    let mut child = cmd.spawn().map_err(|_| {
        PortError::new(
            PortErrorKind::Unavailable,
            "Pi extension scan failed. Check the saved Pi profile on the execution machine.",
        )
    })?;
    let mut stdout_pipe = child.stdout.take();
    let reader = std::thread::spawn(move || -> io::Result<Vec<u8>> {
        let mut buf = Vec::new();
        if let Some(mut pipe) = stdout_pipe.take() {
            let mut chunk = [0u8; 8192];
            loop {
                let n = pipe.read(&mut chunk)?;
                if n == 0 {
                    break;
                }
                if buf.len().saturating_add(n) > PI_SCAN_MAX_OUTPUT_BYTES {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "output too large",
                    ));
                }
                buf.extend_from_slice(&chunk[..n]);
            }
        }
        Ok(buf)
    });
    let started = registry.clock.now_monotonic_ms();
    let timeout_ms = PI_SCAN_TIMEOUT.as_millis() as u64;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if registry.clock.now_monotonic_ms().elapsed_since(started) >= timeout_ms {
                    use lody_telemetry::ResultObserveExt as _;
                    child
                        .kill()
                        .log_debug_if_err("managed_runtime.pi_scan_kill");
                    child
                        .wait()
                        .log_debug_if_err("managed_runtime.pi_scan_wait");
                    return Err(PortError::new(
                        PortErrorKind::Timeout,
                        "Pi extension scan failed. Check the saved Pi profile on the execution machine.",
                    ));
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(_) => {
                use lody_telemetry::ResultObserveExt as _;
                child
                    .kill()
                    .log_debug_if_err("managed_runtime.pi_scan_kill");
                child
                    .wait()
                    .log_debug_if_err("managed_runtime.pi_scan_wait");
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "Pi extension scan failed. Check the saved Pi profile on the execution machine.",
                ));
            }
        }
    };
    let raw = reader
        .join()
        .ok()
        .and_then(Result::ok)
        .filter(|_| status.success())
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "Pi extension scan failed. Check the saved Pi profile on the execution machine.",
            )
        })?;
    let discovery: lody_ports::PiExtensionDiscovery =
        serde_json::from_slice(&raw).map_err(|_| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "Pi extension scan failed. Check the saved Pi profile on the execution machine.",
            )
        })?;
    let valid = discovery.version == 1
        && discovery.agent_dir.len() <= 4096
        && discovery.extensions.len() <= 256
        && discovery.warnings.len() <= 32
        && discovery.warnings.iter().all(|w| w.len() <= 4096)
        && discovery.extensions.iter().all(|e| {
            !e.path.is_empty()
                && e.path.len() <= 4096
                && e.name.len() <= 4096
                && matches!(e.source.as_str(), "package" | "settings" | "directory")
        });
    if !valid {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Pi extension scan failed. Check the saved Pi profile on the execution machine.",
        ));
    }
    Ok(discovery)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NodePackageArtifactEntry {
    file_name: String,
    sha256: String,
    size: u64,
    cmd: String,
}

#[derive(Debug, Clone)]
struct ResolvedArchive {
    runtime_name: &'static str,
    version: String,
    platform_arch: String,
    is_node_package: bool,
    min_node_version: Option<String>,
    file_name: String,
    sha256: String,
    size: u64,
    cmd: String,
    strip_components: u32,
    executable_sha256: Option<String>,
    executable_size: Option<u64>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstallMetadataV1 {
    schema_version: u32,
    runtime_name: String,
    runtime_version: String,
    platform_arch: String,
    command: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    min_node_version: Option<String>,
    archive_sha256: String,
    archive_size: u64,
    installed_at: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstallMetadataLegacy {
    name: String,
    version: String,
    platform: String,
    archive_sha256: String,
    archive_size: u64,
    installed_at: String,
}

#[derive(Debug, Clone)]
struct VerifiedInstall {
    version: String,
    platform_arch: String,
    command: PathBuf,
    archive_sha256: String,
    archive_size: u64,
    min_node_version: Option<String>,
    installed_at: String,
    cmd_rel: String,
}

struct InFlightState {
    done: bool,
    outcome: Option<AcpBinaryInstallOutcome>,
    listeners: Vec<Arc<dyn Fn(AcpBinaryProgress) + Send + Sync>>,
    phase: String,
    percent: Option<u8>,
}

type InFlightSlot = Arc<(Mutex<InFlightState>, Condvar)>;

#[derive(Clone)]
pub(crate) struct InFlightRegistry {
    entries: Arc<Mutex<BTreeMap<String, InFlightSlot>>>,
    failed_runtimes: Arc<Mutex<BTreeSet<String>>>,
    clock: Arc<dyn ClockPort>,
    ids: Arc<dyn IdGeneratorPort>,
}

impl Default for InFlightRegistry {
    fn default() -> Self {
        Self {
            entries: Arc::new(Mutex::new(BTreeMap::new())),
            failed_runtimes: Arc::new(Mutex::new(BTreeSet::new())),
            clock: Arc::new(VirtualClock::default()),
            ids: Arc::new(SequentialIdGenerator::default()),
        }
    }
}

impl InFlightRegistry {
    pub(crate) fn with_effects(clock: Arc<dyn ClockPort>, ids: Arc<dyn IdGeneratorPort>) -> Self {
        Self {
            entries: Arc::new(Mutex::new(BTreeMap::new())),
            failed_runtimes: Arc::new(Mutex::new(BTreeSet::new())),
            clock,
            ids,
        }
    }

    fn runtime_update_for(&self, archive: &ResolvedArchive) -> AcpRuntimeUpdate {
        let key = format!(
            "{}:{}:{}",
            archive.runtime_name, archive.version, archive.platform_arch
        );
        let slot = self
            .entries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&key)
            .cloned();
        if let Some(slot) = slot {
            let st = slot
                .0
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if !st.done {
                return AcpRuntimeUpdate {
                    target_version: archive.version.clone(),
                    phase: st.phase.clone(),
                    percent: st.percent,
                };
            }
        }
        let failed = self
            .failed_runtimes
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .contains(archive.runtime_name);
        AcpRuntimeUpdate {
            target_version: archive.version.clone(),
            phase: if failed { "failed" } else { "available" }.to_string(),
            percent: None,
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct HostTarget<'a> {
    platform: &'a str,
    arch: &'a str,
    is_musl: bool,
}

fn current_host_target() -> HostTarget<'static> {
    let (platform, arch) = host_platform_and_arch();
    HostTarget {
        platform,
        arch,
        is_musl: is_host_musl_libc(platform, arch),
    }
}

pub(crate) fn target_manifest_version_for_agent(agent_type: &str) -> Option<String> {
    match resolve_archive_for_agent(agent_type) {
        Ok(Ok(archive)) => Some(archive.version),
        _ => None,
    }
}

fn host_platform_and_arch() -> (&'static str, &'static str) {
    let platform = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    };
    let arch = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        other => other,
    };
    (platform, arch)
}

fn classify_proc_maps_musl(proc_maps: &str) -> Option<bool> {
    let mut saw_glibc = false;
    for line in proc_maps.lines() {
        let Some(path) = line.split_whitespace().nth(5) else {
            continue;
        };
        if !path.starts_with('/') {
            continue;
        }
        let file_name = path.rsplit('/').next().unwrap_or("");
        if file_name.starts_with("ld-musl-") || file_name.starts_with("libc.musl-") {
            return Some(true);
        }
        if file_name.starts_with("ld-linux-")
            || file_name == "libc.so.6"
            || (file_name.starts_with("libc-") && file_name.ends_with(".so"))
        {
            saw_glibc = true;
        }
    }
    if saw_glibc { Some(false) } else { None }
}

fn detect_linux_musl(
    proc_maps: Option<&str>,
    sys_root: &Path,
    arch: &str,
    compiled_musl: bool,
) -> bool {
    if let Some(maps) = proc_maps
        && let Some(is_musl) = classify_proc_maps_musl(maps)
    {
        return is_musl;
    }
    if sys_root.join("etc/alpine-release").exists() {
        return true;
    }
    let musl_linker_exists = match arch {
        "x64" => sys_root.join("lib/ld-musl-x86_64.so.1").exists(),
        "arm64" => sys_root.join("lib/ld-musl-aarch64.so.1").exists(),
        _ => false,
    };
    let glibc_runtime_exists = [
        "lib64/ld-linux-x86-64.so.2",
        "lib/ld-linux-aarch64.so.1",
        "lib/x86_64-linux-gnu/libc.so.6",
        "lib/aarch64-linux-gnu/libc.so.6",
        "lib64/libc.so.6",
        "usr/lib/libc.so.6",
        "usr/lib64/libc.so.6",
        "lib/libc.so.6",
    ]
    .iter()
    .any(|rel| sys_root.join(rel).exists());

    if musl_linker_exists && !glibc_runtime_exists {
        return true;
    }
    if glibc_runtime_exists {
        return false;
    }
    compiled_musl
}

/// Host libc does not change for the life of this process; probe once on Linux
/// so capability refreshes and binary status checks do not repeatedly scan `/proc/self/maps`.
fn is_host_musl_libc(platform: &str, arch: &str) -> bool {
    if platform != "linux" {
        return false;
    }
    static IS_MUSL: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *IS_MUSL.get_or_init(|| {
        let proc_maps = fs::read_to_string("/proc/self/maps");
        detect_linux_musl(
            proc_maps.as_deref().ok(),
            Path::new("/"),
            arch,
            cfg!(target_env = "musl"),
        )
    })
}

fn sanitize_segment(segment: &str) -> String {
    segment
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect()
}

pub(crate) fn sha256_file_hex_and_size(path: &Path) -> PortResult<(String, u64)> {
    let mut file =
        File::open(path).map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        total = total.saturating_add(n as u64);
    }
    Ok((hex::encode(hasher.finalize()), total))
}

fn parse_semver_triple(raw: &str) -> Option<(u64, u64, u64)> {
    let trimmed = raw.trim().trim_start_matches('v');
    let core = trimmed.split(['-', '+']).next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    Some((major, minor, patch))
}

fn node_version_at_least(current: &str, required: &str) -> bool {
    match (parse_semver_triple(current), parse_semver_triple(required)) {
        (Some(c), Some(r)) => c >= r,
        _ => false,
    }
}

const NODE_VERSION_PROBE_TIMEOUT: Duration = Duration::from_secs(60);
const NODE_VERSION_EXIT_GRACE: Duration = Duration::from_millis(250);
const NODE_VERSION_MAX_OUTPUT_BYTES: usize = 4096;

fn kill_and_reap_probe_child(
    child: &mut std::process::Child,
    #[cfg_attr(not(unix), allow(unused_variables))] pid: u32,
    #[cfg_attr(not(windows), allow(unused_variables))] job: Option<lody_win_pipe_acl::JobObject>,
) {
    use lody_telemetry::ResultObserveExt as _;
    #[cfg(unix)]
    crate::session::process::send_pgid_signal(
        pid,
        rustix::process::Signal::KILL,
        "managed_runtime.node_version_kill_pgid",
    );
    #[cfg(windows)]
    drop(job);
    child
        .kill()
        .log_trace_if_err("managed_runtime.node_version_kill");
    child
        .wait()
        .log_debug_if_err("managed_runtime.node_version_wait");
}

fn run_node_version_probe(cmd: Command, timeout: Duration) -> Option<String> {
    run_node_version_probe_inner(
        cmd,
        timeout,
        #[cfg(test)]
        None,
    )
}

fn run_node_version_probe_inner(
    mut cmd: Command,
    timeout: Duration,
    #[cfg(test)] ready_file: Option<&Path>,
) -> Option<String> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd.spawn().ok()?;
    let pid = child.id();
    #[cfg(windows)]
    let job = match lody_win_pipe_acl::JobObject::new_kill_on_close() {
        Ok(job) if job.assign_child(&child).is_ok() => Some(job),
        _ => None,
    };
    #[cfg(not(windows))]
    let job: Option<lody_win_pipe_acl::JobObject> = None;

    let Some(stdout) = child.stdout.take() else {
        kill_and_reap_probe_child(&mut child, pid, job);
        return None;
    };

    let (tx, rx) = std::sync::mpsc::channel::<Vec<u8>>();
    if std::thread::Builder::new()
        .name("lody-node-version-stdout".to_string())
        .spawn(move || {
            let mut buf = Vec::new();
            let mut limited = stdout.take((NODE_VERSION_MAX_OUTPUT_BYTES + 1) as u64);
            if limited.read_to_end(&mut buf).is_err() {
                buf.clear();
            }
            drop(tx.send(buf));
        })
        .is_err()
    {
        kill_and_reap_probe_child(&mut child, pid, job);
        return None;
    }

    #[cfg(test)]
    let mut pre_received: Option<Result<Vec<u8>, std::sync::mpsc::RecvTimeoutError>> = None;
    #[cfg(test)]
    if let Some(ready_path) = ready_file {
        for _ in 0..500 {
            if fs::read_to_string(ready_path).is_ok_and(|s| s.ends_with('\n')) {
                break;
            }
            match rx.recv_timeout(Duration::from_millis(10)) {
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
                other => {
                    pre_received = Some(other);
                    break;
                }
            }
        }
    }
    #[cfg(test)]
    let recv_result = match pre_received {
        Some(res) => res,
        None => rx.recv_timeout(timeout),
    };
    #[cfg(not(test))]
    let recv_result = rx.recv_timeout(timeout);

    let bytes = match recv_result {
        Ok(bytes) => bytes,
        Err(_) => {
            lody_telemetry::tracing::debug!(
                pid = pid,
                timeout_ms = timeout.as_millis() as u64,
                "managed_runtime.node_version_probe_timed_out"
            );
            // Do not join the reader thread on timeout: a grandchild may still hold stdout open.
            kill_and_reap_probe_child(&mut child, pid, job);
            return None;
        }
    };
    if bytes.len() > NODE_VERSION_MAX_OUTPUT_BYTES {
        kill_and_reap_probe_child(&mut child, pid, job);
        return None;
    }

    let status = match crate::authentication::wait_auth_child_exit_bounded(
        &mut child,
        NODE_VERSION_EXIT_GRACE,
    ) {
        Ok(Some(status)) => status,
        Ok(None) | Err(_) => {
            kill_and_reap_probe_child(&mut child, pid, job);
            return None;
        }
    };
    if !status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&bytes).trim().to_string();
    let normalized = text.trim_start_matches('v').to_string();
    parse_semver_triple(&normalized).map(|_| normalized)
}

fn detect_host_node_version() -> Option<String> {
    if let Some(shell_env) = crate::login_shell_env::get_cached_login_shell_env()
        && let Some(ver) = detect_node_version_for_env(&BTreeMap::new(), Some(&shell_env))
    {
        return Some(ver);
    }
    let mut cmd = Command::new("node");
    cmd.arg("--version");
    run_node_version_probe(cmd, NODE_VERSION_PROBE_TIMEOUT)
}

/// Resolves the host Node version using the same merged `base_env` + login-shell `PATH`
/// pipeline that managed Pi launches use. Never caches a failed lookup.
pub fn detect_node_version_for_env(
    base_env: &BTreeMap<String, String>,
    login_shell_env: Option<&BTreeMap<String, String>>,
) -> Option<String> {
    detect_node_version_for_env_with_timeout(base_env, login_shell_env, NODE_VERSION_PROBE_TIMEOUT)
}

fn detect_node_version_for_env_with_timeout(
    base_env: &BTreeMap<String, String>,
    login_shell_env: Option<&BTreeMap<String, String>>,
    timeout: Duration,
) -> Option<String> {
    detect_node_version_for_env_with_timeout_inner(
        base_env,
        login_shell_env,
        timeout,
        #[cfg(test)]
        None,
    )
}

#[cfg(test)]
fn detect_node_version_for_env_with_timeout_and_ready_file(
    base_env: &BTreeMap<String, String>,
    login_shell_env: Option<&BTreeMap<String, String>>,
    timeout: Duration,
    ready_file: Option<&Path>,
) -> Option<String> {
    detect_node_version_for_env_with_timeout_inner(base_env, login_shell_env, timeout, ready_file)
}

fn detect_node_version_for_env_with_timeout_inner(
    base_env: &BTreeMap<String, String>,
    login_shell_env: Option<&BTreeMap<String, String>>,
    timeout: Duration,
    #[cfg(test)] ready_file: Option<&Path>,
) -> Option<String> {
    if crate::node_runtime::EMBEDDED {
        return Some(crate::node_runtime::VERSION.to_string());
    }
    let merged = crate::launch::env_pipeline::merge_login_shell_env(
        base_env,
        login_shell_env,
        None,
        None,
        None,
    );
    let path_val = merged
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("PATH"))
        .map(|(_, v)| v.as_str())?;
    let bin_name = if cfg!(windows) { "node.exe" } else { "node" };
    let node_bin = std::env::split_paths(path_val)
        .map(|dir| dir.join(bin_name))
        .find(|p| p.is_file())?;
    let mut cmd = Command::new(node_bin);
    cmd.arg("--version").env_clear().envs(&merged);
    run_node_version_probe_inner(
        cmd,
        timeout,
        #[cfg(test)]
        ready_file,
    )
}

fn map_runtime_name(agent_type: &str) -> Option<&'static str> {
    match agent_type.trim() {
        "antigravity" => Some("antigravity"),
        "codex" => Some("codex"),
        "claude" | "claude-code" => Some("claude-code"),
        "kimi" | "kimi-code" => Some("kimi-code"),
        "pi" => Some("pi"),
        "grok" | "grok-build" => Some("grok-build"),
        "devin" => Some("devin"),
        _ => None,
    }
}

fn resolve_multi_platform_archive(
    runtime_name: &'static str,
    manifest_json: &str,
    cmd: &str,
    strip_components: u32,
    host: HostTarget<'_>,
) -> Result<Result<ResolvedArchive, String>, String> {
    let base_platform_arch = format!("{}-{}", host.platform, host.arch);
    if !matches!(host.platform, "darwin" | "linux" | "win32")
        || !matches!(host.arch, "arm64" | "x64")
    {
        return Ok(Err(base_platform_arch));
    }
    let supports_musl_suffix = matches!(runtime_name, "claude-code" | "antigravity");
    let platform_arch = if host.platform == "linux" && supports_musl_suffix && host.is_musl {
        format!("{base_platform_arch}-musl")
    } else {
        base_platform_arch
    };
    let manifest: MultiPlatformManifest =
        serde_json::from_str(manifest_json).map_err(|e| format!("invalid manifest: {e}"))?;
    let Some(entry) = manifest.artifacts.get(&platform_arch) else {
        return Ok(Err(platform_arch));
    };
    Ok(Ok(ResolvedArchive {
        runtime_name,
        version: manifest.version,
        platform_arch,
        is_node_package: false,
        min_node_version: None,
        file_name: entry.file_name.clone(),
        sha256: entry.sha256.clone(),
        size: entry.size,
        cmd: cmd.to_string(),
        strip_components,
        executable_sha256: entry.executable_sha256.clone(),
        executable_size: entry.executable_size,
    }))
}

fn resolve_archive_with_host(
    agent_type: &str,
    host: HostTarget<'_>,
) -> Result<Result<ResolvedArchive, String>, String> {
    let Some(runtime_name) = map_runtime_name(agent_type) else {
        return Err(format!("Unknown managed ACP agent: {agent_type}"));
    };
    let is_windows = host.platform == "win32";

    match runtime_name {
        "kimi-code" | "pi" => {
            if runtime_name == "pi"
                && (!matches!(host.platform, "darwin" | "linux" | "win32")
                    || !matches!(host.arch, "arm64" | "x64"))
            {
                return Ok(Err(format!("{}-{}", host.platform, host.arch)));
            }
            let raw = if runtime_name == "kimi-code" {
                KIMI_MANIFEST_JSON
            } else {
                PI_MANIFEST_JSON
            };
            let manifest: NodePackageManifest =
                serde_json::from_str(raw).map_err(|e| format!("invalid manifest: {e}"))?;
            Ok(Ok(ResolvedArchive {
                runtime_name,
                version: manifest.version,
                platform_arch: "node".to_string(),
                is_node_package: true,
                min_node_version: manifest.min_node_version,
                file_name: manifest.artifact.file_name,
                sha256: manifest.artifact.sha256,
                size: manifest.artifact.size,
                cmd: manifest.artifact.cmd,
                strip_components: 0,
                executable_sha256: None,
                executable_size: None,
            }))
        }
        _ => {
            let (raw, cmd, strip_components) = match runtime_name {
                "antigravity" => (
                    ANTIGRAVITY_MANIFEST_JSON,
                    if is_windows { "agy.exe" } else { "agy" },
                    0,
                ),
                "codex" => (
                    CODEX_MANIFEST_JSON,
                    if is_windows {
                        "bin/codex.exe"
                    } else {
                        "bin/codex"
                    },
                    0,
                ),
                "claude-code" => (
                    CLAUDE_MANIFEST_JSON,
                    if is_windows { "claude.exe" } else { "claude" },
                    1,
                ),
                "grok-build" => (
                    GROK_MANIFEST_JSON,
                    if is_windows { "grok.exe" } else { "grok" },
                    0,
                ),
                "devin" => (
                    DEVIN_MANIFEST_JSON,
                    if is_windows {
                        "bin/devin.exe"
                    } else {
                        "bin/devin"
                    },
                    0,
                ),
                _ => return Err(format!("Unknown managed ACP agent: {agent_type}")),
            };
            resolve_multi_platform_archive(runtime_name, raw, cmd, strip_components, host)
        }
    }
}

fn resolve_archive_for_agent(agent_type: &str) -> Result<Result<ResolvedArchive, String>, String> {
    resolve_archive_with_host(agent_type, current_host_target())
}

fn read_install_dir(
    runtime_name: &str,
    version: &str,
    platform_arch: &str,
    default_cmd: &str,
    dir: &Path,
) -> Option<VerifiedInstall> {
    if !dir.join(COMPLETE_MARKER).exists() {
        return None;
    }
    let meta_raw = fs::read_to_string(dir.join("metadata.json")).ok()?;
    if let Ok(v1) = serde_json::from_str::<InstallMetadataV1>(&meta_raw)
        && v1.schema_version == 1
        && v1.runtime_name == runtime_name
        && v1.runtime_version == version
        && v1.platform_arch == platform_arch
    {
        let cmd_path = dir.join(&v1.command);
        if cmd_path.exists() {
            return Some(VerifiedInstall {
                version: v1.runtime_version,
                platform_arch: v1.platform_arch,
                command: cmd_path,
                archive_sha256: v1.archive_sha256,
                archive_size: v1.archive_size,
                min_node_version: v1.min_node_version,
                installed_at: v1.installed_at,
                cmd_rel: v1.command,
            });
        }
    }
    if let Ok(legacy) = serde_json::from_str::<InstallMetadataLegacy>(&meta_raw)
        && legacy.name == runtime_name
        && legacy.version == version
        && legacy.platform == platform_arch
    {
        let cmd_path = dir.join(default_cmd);
        if cmd_path.exists() {
            return Some(VerifiedInstall {
                version: legacy.version,
                platform_arch: legacy.platform,
                command: cmd_path,
                archive_sha256: legacy.archive_sha256,
                archive_size: legacy.archive_size,
                min_node_version: None,
                installed_at: legacy.installed_at,
                cmd_rel: default_cmd.to_string(),
            });
        }
    }
    None
}

fn candidate_platform_dirs(version_dir: &Path, platform_arch: &str) -> Vec<PathBuf> {
    let seg = sanitize_segment(platform_arch);
    let mut dirs = vec![version_dir.join(&seg)];
    let gen_prefix = format!("{seg}.gen-");
    if let Ok(entries) = fs::read_dir(version_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            if let Some(s) = name.to_str()
                && s.starts_with(&gen_prefix)
                && entry.path().is_dir()
            {
                dirs.push(entry.path());
            }
        }
    }
    dirs
}

fn read_current_installation(
    install_root: &Path,
    archive: &ResolvedArchive,
) -> Option<VerifiedInstall> {
    let version_dir = install_root
        .join(sanitize_segment(archive.runtime_name))
        .join(sanitize_segment(&archive.version));
    let mut matches = Vec::new();
    for dir in candidate_platform_dirs(&version_dir, &archive.platform_arch) {
        if let Some(inst) = read_install_dir(
            archive.runtime_name,
            &archive.version,
            &archive.platform_arch,
            &archive.cmd,
            &dir,
        ) && inst.cmd_rel == archive.cmd
            && inst.archive_sha256.eq_ignore_ascii_case(&archive.sha256)
            && inst.archive_size == archive.size
            && inst.min_node_version == archive.min_node_version
        {
            matches.push(inst);
        }
    }
    matches.sort_by(|a, b| b.installed_at.cmp(&a.installed_at));
    matches.into_iter().next()
}

fn find_reusable_installation(
    install_root: &Path,
    archive: &ResolvedArchive,
) -> Option<VerifiedInstall> {
    let runtime_root = install_root.join(sanitize_segment(archive.runtime_name));
    let target_seg = sanitize_segment(&archive.version);
    let mut matches = Vec::new();
    let Ok(entries) = fs::read_dir(&runtime_root) else {
        return None;
    };
    for entry in entries.flatten() {
        if !entry.path().is_dir() {
            continue;
        }
        let Some(ver) = entry.file_name().to_str().map(ToOwned::to_owned) else {
            continue;
        };
        if ver == target_seg {
            continue;
        }
        for dir in candidate_platform_dirs(&entry.path(), &archive.platform_arch) {
            if let Some(inst) = read_install_dir(
                archive.runtime_name,
                &ver,
                &archive.platform_arch,
                &archive.cmd,
                &dir,
            ) {
                matches.push(inst);
            }
        }
    }
    matches.sort_by(|a, b| b.installed_at.cmp(&a.installed_at));
    matches.into_iter().next()
}

fn check_host_node_compat(min_node: Option<&str>) -> Option<(String, String)> {
    let required = min_node?;
    if crate::node_runtime::EMBEDDED
        && node_version_at_least(crate::node_runtime::VERSION, required)
    {
        return None;
    }
    let current = detect_host_node_version().unwrap_or_else(|| "0.0.0".to_string());
    if node_version_at_least(&current, required) {
        None
    } else {
        Some((current, required.to_string()))
    }
}

pub(crate) fn query_acp_binary_status(
    registry: &InFlightRegistry,
    install_root: &Path,
    agent_type: &str,
) -> AcpBinaryStatus {
    query_acp_binary_status_with_host(registry, install_root, agent_type, current_host_target())
}

pub(crate) fn list_available_updates(install_root: &Path) -> Vec<(String, String)> {
    list_available_updates_with_host(install_root, current_host_target())
}

fn list_available_updates_with_host(
    install_root: &Path,
    host: HostTarget<'_>,
) -> Vec<(String, String)> {
    let mut updates = Vec::new();
    for &name in MANAGED_RUNTIME_NAMES {
        let Ok(Ok(archive)) = resolve_archive_with_host(name, host) else {
            continue;
        };
        if read_current_installation(install_root, &archive)
            .is_some_and(|inst| check_host_node_compat(inst.min_node_version.as_deref()).is_none())
        {
            continue;
        }
        let has_reusable_fallback = find_reusable_installation(install_root, &archive)
            .is_some_and(|inst| check_host_node_compat(inst.min_node_version.as_deref()).is_none());
        let target_installable =
            check_host_node_compat(archive.min_node_version.as_deref()).is_none();
        if has_reusable_fallback && target_installable {
            updates.push((name.to_string(), archive.version));
        }
    }
    updates
}

pub(crate) fn prune_superseded_versions(install_root: &Path, agent_type: &str) {
    prune_superseded_versions_with_host(install_root, agent_type, current_host_target());
}

fn prune_superseded_versions_with_host(
    install_root: &Path,
    agent_type: &str,
    host: HostTarget<'_>,
) {
    let Ok(Ok(archive)) = resolve_archive_with_host(agent_type, host) else {
        return;
    };
    let mut retained = std::collections::HashSet::new();
    retained.insert(sanitize_segment(&archive.version));
    if let Some(current) = read_current_installation(install_root, &archive) {
        retained.insert(sanitize_segment(&current.version));
    }
    if let Some(fallback) = find_reusable_installation(install_root, &archive) {
        retained.insert(sanitize_segment(&fallback.version));
    }

    let runtime_root = install_root.join(sanitize_segment(archive.runtime_name));
    let Ok(entries) = fs::read_dir(&runtime_root) else {
        return;
    };
    for entry in entries.flatten() {
        let version_dir = entry.path();
        if !version_dir.is_dir() {
            continue;
        }
        let Some(ver) = entry.file_name().to_str().map(ToOwned::to_owned) else {
            continue;
        };
        if retained.contains(&ver) {
            continue;
        }
        let Ok(children) = fs::read_dir(&version_dir) else {
            lody_telemetry::tracing::warn!(
                runtime = archive.runtime_name,
                version = %ver,
                "skipping managed runtime cache cleanup: unreadable version directory"
            );
            continue;
        };
        // Never collect a repair tree (`.gen-*`) or an unreadable/corrupt original
        // merely because another version became current.
        let has_repair_tree = children.flatten().any(|child| {
            child.path().is_dir()
                && child
                    .file_name()
                    .to_str()
                    .is_some_and(|n| n.contains(".gen-"))
        });
        if has_repair_tree {
            continue;
        }
        let has_valid_install = candidate_platform_dirs(&version_dir, &archive.platform_arch)
            .into_iter()
            .any(|dir| {
                read_install_dir(
                    archive.runtime_name,
                    &ver,
                    &archive.platform_arch,
                    &archive.cmd,
                    &dir,
                )
                .is_some()
            });
        if !has_valid_install {
            lody_telemetry::tracing::warn!(
                runtime = archive.runtime_name,
                version = %ver,
                "skipping managed runtime cache cleanup: unrecognized or corrupt installation"
            );
            continue;
        }
        if let Err(err) = fs::remove_dir_all(&version_dir) {
            lody_telemetry::tracing::warn!(
                runtime = archive.runtime_name,
                version = %ver,
                error = %err,
                "failed to prune superseded managed runtime version"
            );
        }
    }
}

pub(crate) fn prepare_cache(install_root: &Path) {
    for &name in MANAGED_RUNTIME_NAMES {
        prune_superseded_versions(install_root, name);
    }
}

fn query_acp_binary_status_with_host(
    registry: &InFlightRegistry,
    install_root: &Path,
    agent_type: &str,
    host: HostTarget<'_>,
) -> AcpBinaryStatus {
    if crate::launch::builtin::find_builtin_spec(agent_type)
        .is_some_and(|s| s.runtime_name.is_none())
    {
        return AcpBinaryStatus {
            agent_type: agent_type.to_owned(),
            status: "not-applicable".into(),
            command: None,
            install_path: None,
            platform_arch: None,
            version: None,
            runtime_update: None,
            current: None,
            required: None,
            error: None,
        };
    }
    let archive = match resolve_archive_with_host(agent_type, host) {
        Ok(Ok(a)) => a,
        Ok(Err(platform_arch)) => {
            return AcpBinaryStatus {
                agent_type: agent_type.to_string(),
                status: "unsupported-platform".to_string(),
                command: None,
                install_path: None,
                platform_arch: Some(platform_arch),
                version: None,
                runtime_update: None,
                current: None,
                required: None,
                error: None,
            };
        }
        Err(err) => {
            return AcpBinaryStatus {
                agent_type: agent_type.to_string(),
                status: "not-installed".to_string(),
                command: None,
                install_path: None,
                platform_arch: None,
                version: None,
                runtime_update: None,
                current: None,
                required: None,
                error: Some(err),
            };
        }
    };

    if let Some(inst) = read_current_installation(install_root, &archive)
        && check_host_node_compat(inst.min_node_version.as_deref()).is_none()
    {
        let cmd_str = inst.command.to_string_lossy().into_owned();
        return AcpBinaryStatus {
            agent_type: agent_type.to_string(),
            status: "installed".to_string(),
            command: Some(cmd_str.clone()),
            install_path: Some(cmd_str),
            platform_arch: Some(inst.platform_arch),
            version: Some(inst.version),
            runtime_update: None,
            current: None,
            required: None,
            error: None,
        };
    }

    if let Some(fallback) = find_reusable_installation(install_root, &archive)
        && check_host_node_compat(fallback.min_node_version.as_deref()).is_none()
    {
        let cmd_str = fallback.command.to_string_lossy().into_owned();
        let target_installable =
            check_host_node_compat(archive.min_node_version.as_deref()).is_none();
        let runtime_update = if target_installable && fallback.version != archive.version {
            Some(registry.runtime_update_for(&archive))
        } else {
            None
        };
        return AcpBinaryStatus {
            agent_type: agent_type.to_string(),
            status: "installed".to_string(),
            command: Some(cmd_str.clone()),
            install_path: Some(cmd_str),
            platform_arch: Some(fallback.platform_arch),
            version: Some(fallback.version),
            runtime_update,
            current: None,
            required: None,
            error: None,
        };
    }

    if let Some((current, required)) = check_host_node_compat(archive.min_node_version.as_deref()) {
        return AcpBinaryStatus {
            agent_type: agent_type.to_string(),
            status: "incompatible-host".to_string(),
            command: None,
            install_path: None,
            platform_arch: Some(archive.platform_arch),
            version: Some(archive.version),
            runtime_update: None,
            current: Some(current),
            required: Some(required),
            error: None,
        };
    }

    let runtime_update = Some(registry.runtime_update_for(&archive));
    AcpBinaryStatus {
        agent_type: agent_type.to_string(),
        status: "not-installed".to_string(),
        command: None,
        install_path: None,
        platform_arch: Some(archive.platform_arch),
        version: Some(archive.version),
        runtime_update,
        current: None,
        required: None,
        error: None,
    }
}

fn make_progress(
    agent_type: &str,
    archive: &ResolvedArchive,
    status: &str,
    downloaded_bytes: Option<u64>,
    percent: Option<u8>,
    command: Option<String>,
) -> AcpBinaryProgress {
    AcpBinaryProgress {
        agent_type: agent_type.to_string(),
        status: status.to_string(),
        downloaded_bytes,
        total_bytes: Some(archive.size),
        percent,
        platform_arch: Some(archive.platform_arch.clone()),
        version: Some(archive.version.clone()),
        current: None,
        required: None,
        command,
        error: None,
    }
}

fn compute_percent(downloaded: u64, total: u64) -> Option<u8> {
    if total == 0 {
        return None;
    }
    let pct = downloaded.saturating_mul(100) / total;
    Some(u8::try_from(pct.min(100)).unwrap_or(100))
}

#[cfg_attr(not(unix), allow(unused_variables))]
fn mark_executable(path: &Path) {
    #[cfg(unix)]
    {
        use lody_telemetry::ResultObserveExt as _;
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o755))
            .log_debug_if_err("managed_runtime.chmod_executable");
    }
}

#[cfg_attr(not(unix), allow(unused_variables))]
fn publish_bin_symlink(install_root: &Path, runtime_name: &str, cmd_path: &Path) {
    #[cfg(unix)]
    {
        use lody_telemetry::ResultObserveExt as _;
        let bin_dir = install_root.join("bin");
        if fs::create_dir_all(&bin_dir).is_err() {
            return;
        }
        let link = bin_dir.join(sanitize_segment(runtime_name));
        fs::remove_file(&link).log_trace_if_err("managed_runtime.remove_old_symlink");
        std::os::unix::fs::symlink(cmd_path, &link)
            .log_warn_if_err("managed_runtime.create_bin_symlink");
    }
}

fn extract_tar_zst(
    archive_path: &Path,
    unpack_dir: &Path,
    strip_components: u32,
) -> PortResult<()> {
    let file = File::open(archive_path)
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
    let mut decoder = zstd::stream::read::Decoder::new(file)
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("zstd init failed: {e}")))?;

    let mut cmd = Command::new("tar");
    cmd.arg("-xf").arg("-").arg("-C").arg(unpack_dir);
    if strip_components > 0 {
        cmd.arg(format!("--strip-components={strip_components}"));
    }
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| {
            PortError::new(PortErrorKind::Unavailable, format!("tar spawn failed: {e}"))
        })?;

    let copy_result = {
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| PortError::new(PortErrorKind::Internal, "tar stdin missing"))?;
        io::copy(&mut decoder, &mut stdin)
    };
    let output = child
        .wait_with_output()
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, format!("tar wait failed: {e}")))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(PortError::new(
            PortErrorKind::Internal,
            format!("tar extract failed ({}): {stderr}", output.status),
        ));
    }
    copy_result
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("zstd decode failed: {e}")))?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn download_archive(
    base_url: &str,
    proxy_url: Option<&str>,
    agent_type: &str,
    archive: &ResolvedArchive,
    part_path: &Path,
    clock: &dyn ClockPort,
    cancel: Option<&std::sync::atomic::AtomicBool>,
    emit: &dyn Fn(AcpBinaryProgress),
) -> PortResult<()> {
    if cancel.is_some_and(|c| c.load(std::sync::atomic::Ordering::Relaxed)) {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "managed runtime download cancelled",
        ));
    }
    if let Some(parent) = part_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
    }

    let existing_len = fs::metadata(part_path).map(|m| m.len()).unwrap_or(0);
    if existing_len == archive.size {
        emit(make_progress(
            agent_type,
            archive,
            "verifying",
            Some(archive.size),
            Some(100),
            None,
        ));
        return Ok(());
    }

    let trimmed = base_url.trim_end_matches('/');
    let url = format!(
        "{trimmed}/api/runtimes/{}/{}/{}/{}",
        encode_uri_component(archive.runtime_name),
        encode_uri_component(&archive.version),
        encode_uri_component(&archive.platform_arch),
        encode_uri_component(&archive.file_name),
    );

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;

    let proxy_owned = proxy_url.map(ToOwned::to_owned);
    let resume_from = if existing_len > 0 && existing_len < archive.size {
        existing_len
    } else {
        0
    };

    rt.block_on(async move {
        let mut builder = reqwest::Client::builder().connect_timeout(Duration::from_secs(30));
        if let Some(proxy_raw) = proxy_owned
            && let Ok(proxy) = reqwest::Proxy::all(&proxy_raw)
        {
            builder = builder.proxy(proxy);
        }
        let client = builder
            .build()
            .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;

        let mut req = client.get(&url);
        if resume_from > 0 {
            req = req.header(reqwest::header::RANGE, format!("bytes={resume_from}-"));
        }
        let mut resp = tokio::time::timeout(DOWNLOAD_IDLE_TIMEOUT, req.send())
            .await
            .map_err(|_| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    format!("Timed out fetching managed runtime from {url}"),
                )
            })?
            .map_err(|e| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    format!("Failed to fetch managed runtime {url}: {e}"),
                )
            })?;

        let status = resp.status();
        let (mut file, mut downloaded) =
            if resume_from > 0 && status == reqwest::StatusCode::PARTIAL_CONTENT {
                let f = OpenOptions::new()
                    .append(true)
                    .open(part_path)
                    .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
                (f, resume_from)
            } else if status.is_success() {
                let f = File::create(part_path)
                    .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
                (f, 0u64)
            } else {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    format!(
                        "Failed to fetch managed runtime {} (HTTP {})",
                        archive.runtime_name,
                        status.as_u16()
                    ),
                ));
            };

        emit(make_progress(
            agent_type,
            archive,
            "downloading",
            Some(downloaded),
            compute_percent(downloaded, archive.size),
            None,
        ));
        let mut last_emit = clock.now_monotonic_ms();

        loop {
            if cancel.is_some_and(|c| c.load(std::sync::atomic::Ordering::Relaxed)) {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "managed runtime download cancelled",
                ));
            }
            let chunk_res = tokio::time::timeout(DOWNLOAD_IDLE_TIMEOUT, resp.chunk())
                .await
                .map_err(|_| {
                    PortError::new(
                        PortErrorKind::Unavailable,
                        format!(
                            "Timed out streaming managed runtime {}",
                            archive.runtime_name
                        ),
                    )
                })?
                .map_err(|e| {
                    PortError::new(
                        PortErrorKind::Unavailable,
                        format!(
                            "Failed to stream managed runtime {}: {e}",
                            archive.runtime_name
                        ),
                    )
                })?;
            let Some(chunk) = chunk_res else {
                break;
            };
            file.write_all(&chunk)
                .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
            downloaded = downloaded.saturating_add(chunk.len() as u64);
            let now_mono = clock.now_monotonic_ms();
            if now_mono.elapsed_since(last_emit) >= PROGRESS_MIN_INTERVAL_MS
                || downloaded >= archive.size
            {
                emit(make_progress(
                    agent_type,
                    archive,
                    "downloading",
                    Some(downloaded),
                    compute_percent(downloaded, archive.size),
                    None,
                ));
                last_emit = now_mono;
            }
        }
        file.flush()
            .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
        Ok(())
    })
}

#[allow(clippy::too_many_arguments)]
fn run_install_uncached(
    source: &ManagedArtifactSource,
    install_root: &Path,
    proxy_url: Option<&str>,
    agent_type: &str,
    archive: &ResolvedArchive,
    clock: &dyn ClockPort,
    ids: &dyn IdGeneratorPort,
    cancel: Option<&std::sync::atomic::AtomicBool>,
    emit: &dyn Fn(AcpBinaryProgress),
) -> PortResult<AcpBinaryInstallOutcome> {
    if cancel.is_some_and(|c| c.load(std::sync::atomic::Ordering::Relaxed)) {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "managed runtime install cancelled",
        ));
    }
    if let Some(inst) = read_current_installation(install_root, archive)
        && check_host_node_compat(inst.min_node_version.as_deref()).is_none()
    {
        let cmd_str = inst.command.to_string_lossy().into_owned();
        emit(make_progress(
            agent_type,
            archive,
            "installed",
            Some(archive.size),
            Some(100),
            Some(cmd_str.clone()),
        ));
        return Ok(AcpBinaryInstallOutcome {
            agent_type: agent_type.to_string(),
            success: true,
            command: Some(cmd_str.clone()),
            install_path: Some(cmd_str),
            version: Some(inst.version),
            error: None,
        });
    }

    let base_url = match source {
        ManagedArtifactSource::PublicDefault { base_url }
        | ManagedArtifactSource::Mirror { base_url } => base_url.as_str(),
        ManagedArtifactSource::Disabled => {
            return Err(PortError::capability_unavailable("managedRuntimeArtifacts"));
        }
        ManagedArtifactSource::OfflineBundle { bundle_dir } => {
            let offline_file = bundle_dir
                .join(archive.runtime_name)
                .join(&archive.version)
                .join(&archive.platform_arch)
                .join(&archive.file_name);
            if !offline_file.exists() {
                return Err(PortError::new(
                    PortErrorKind::NotFound,
                    format!("offline bundle missing {}", offline_file.display()),
                ));
            }
            return finalize_install_from_archive(
                install_root,
                agent_type,
                archive,
                &offline_file,
                false,
                clock,
                ids,
                emit,
            );
        }
    };

    let part_key = format!(
        "{}-{}-{}-{}",
        sanitize_segment(archive.runtime_name),
        sanitize_segment(&archive.version),
        sanitize_segment(&archive.platform_arch),
        sanitize_segment(&archive.file_name),
    );
    let part_path = install_root
        .join(".downloads")
        .join(format!("{part_key}.part"));

    download_archive(
        base_url, proxy_url, agent_type, archive, &part_path, clock, cancel, emit,
    )?;
    if cancel.is_some_and(|c| c.load(std::sync::atomic::Ordering::Relaxed)) {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "managed runtime install cancelled",
        ));
    }
    finalize_install_from_archive(
        install_root,
        agent_type,
        archive,
        &part_path,
        true,
        clock,
        ids,
        emit,
    )
}

#[allow(clippy::too_many_arguments)]
fn finalize_install_from_archive(
    install_root: &Path,
    agent_type: &str,
    archive: &ResolvedArchive,
    archive_path: &Path,
    remove_archive_on_success: bool,
    clock: &dyn ClockPort,
    ids: &dyn IdGeneratorPort,
    emit: &dyn Fn(AcpBinaryProgress),
) -> PortResult<AcpBinaryInstallOutcome> {
    emit(make_progress(
        agent_type,
        archive,
        "verifying",
        Some(archive.size),
        Some(100),
        None,
    ));
    let (actual_sha, actual_size) = sha256_file_hex_and_size(archive_path)?;
    if actual_size != archive.size {
        if remove_archive_on_success {
            lody_telemetry::ResultObserveExt::log_trace_if_err(
                fs::remove_file(archive_path),
                "managed_runtime.remove_archive",
            );
        }
        return Err(PortError::new(
            PortErrorKind::Conflict,
            format!(
                "Managed runtime {} size mismatch: expected {}, got {actual_size}",
                archive.runtime_name, archive.size
            ),
        ));
    }
    if !actual_sha.eq_ignore_ascii_case(&archive.sha256) {
        if remove_archive_on_success {
            lody_telemetry::ResultObserveExt::log_trace_if_err(
                fs::remove_file(archive_path),
                "managed_runtime.remove_archive",
            );
        }
        return Err(PortError::new(
            PortErrorKind::Conflict,
            format!(
                "Managed runtime {} sha256 mismatch: expected {}, got {actual_sha}",
                archive.runtime_name, archive.sha256
            ),
        ));
    }

    fs::create_dir_all(install_root)
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
    let scratch = tempfile::Builder::new()
        .prefix("tmp-rs-")
        .tempdir_in(install_root)
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
    let unpack_dir = scratch.path().join("unpack");
    fs::create_dir_all(&unpack_dir)
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;

    emit(make_progress(
        agent_type,
        archive,
        "extracting",
        Some(archive.size),
        Some(100),
        None,
    ));
    extract_tar_zst(archive_path, &unpack_dir, archive.strip_components)?;

    let unpacked_cmd = unpack_dir.join(&archive.cmd);
    if !unpacked_cmd.exists() {
        return Err(PortError::new(
            PortErrorKind::Internal,
            format!(
                "Runtime executable '{}' was not found after unpacking",
                archive.cmd
            ),
        ));
    }
    if archive.executable_sha256.is_some() || archive.executable_size.is_some() {
        let (exe_sha, exe_size) = sha256_file_hex_and_size(&unpacked_cmd)?;
        if let Some(expected_sha) = &archive.executable_sha256
            && !exe_sha.eq_ignore_ascii_case(expected_sha)
        {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                format!(
                    "Runtime executable sha256 mismatch for {}: expected {expected_sha}, got {exe_sha}",
                    archive.cmd
                ),
            ));
        }
        if let Some(expected_size) = archive.executable_size
            && exe_size != expected_size
        {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                format!(
                    "Runtime executable size mismatch for {}: expected {expected_size}, got {exe_size}",
                    archive.cmd
                ),
            ));
        }
    }
    mark_executable(&unpacked_cmd);

    emit(make_progress(
        agent_type,
        archive,
        "publishing",
        Some(archive.size),
        Some(100),
        None,
    ));
    let version_dir = install_root
        .join(sanitize_segment(archive.runtime_name))
        .join(sanitize_segment(&archive.version));
    fs::create_dir_all(&version_dir)
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;

    let base_target = version_dir.join(sanitize_segment(&archive.platform_arch));
    let target_dir = if base_target.exists() {
        let generation = ids.next_uuid();
        version_dir.join(format!(
            "{}.gen-{generation}",
            sanitize_segment(&archive.platform_arch)
        ))
    } else {
        base_target
    };
    fs::rename(&unpack_dir, &target_dir)
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;

    let installed_at = clock.now_iso_utc();
    let metadata = InstallMetadataV1 {
        schema_version: 1,
        runtime_name: archive.runtime_name.to_string(),
        runtime_version: archive.version.clone(),
        platform_arch: archive.platform_arch.clone(),
        command: archive.cmd.clone(),
        min_node_version: archive.min_node_version.clone(),
        archive_sha256: archive.sha256.clone(),
        archive_size: archive.size,
        installed_at,
    };
    let meta_bytes = serde_json::to_vec_pretty(&metadata)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    fs::write(target_dir.join("metadata.json"), meta_bytes)
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
    fs::write(target_dir.join(COMPLETE_MARKER), b"")
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;

    let final_cmd = target_dir.join(&archive.cmd);
    if !archive.is_node_package {
        publish_bin_symlink(install_root, archive.runtime_name, &final_cmd);
    }
    if remove_archive_on_success {
        lody_telemetry::ResultObserveExt::log_trace_if_err(
            fs::remove_file(archive_path),
            "managed_runtime.remove_archive_done",
        );
    }

    let cmd_str = final_cmd.to_string_lossy().into_owned();
    emit(make_progress(
        agent_type,
        archive,
        "installed",
        Some(archive.size),
        Some(100),
        Some(cmd_str.clone()),
    ));
    Ok(AcpBinaryInstallOutcome {
        agent_type: agent_type.to_string(),
        success: true,
        command: Some(cmd_str.clone()),
        install_path: Some(cmd_str),
        version: Some(archive.version.clone()),
        error: None,
    })
}

pub(crate) fn install_acp_binary_deduped(
    registry: &InFlightRegistry,
    source: &ManagedArtifactSource,
    install_root: &Path,
    proxy_url: Option<&str>,
    agent_type: &str,
    on_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
) -> AcpBinaryInstallOutcome {
    install_acp_binary_deduped_with_host(
        registry,
        source,
        install_root,
        proxy_url,
        agent_type,
        current_host_target(),
        None,
        on_progress,
    )
}

pub(crate) fn install_acp_binary_deduped_cancellable(
    registry: &InFlightRegistry,
    source: &ManagedArtifactSource,
    install_root: &Path,
    proxy_url: Option<&str>,
    agent_type: &str,
    cancel: &std::sync::atomic::AtomicBool,
    on_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
) -> AcpBinaryInstallOutcome {
    install_acp_binary_deduped_with_host(
        registry,
        source,
        install_root,
        proxy_url,
        agent_type,
        current_host_target(),
        Some(cancel),
        on_progress,
    )
}

#[allow(clippy::too_many_arguments)]
fn install_acp_binary_deduped_with_host(
    registry: &InFlightRegistry,
    source: &ManagedArtifactSource,
    install_root: &Path,
    proxy_url: Option<&str>,
    agent_type: &str,
    host: HostTarget<'_>,
    cancel: Option<&std::sync::atomic::AtomicBool>,
    on_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
) -> AcpBinaryInstallOutcome {
    let archive = match resolve_archive_with_host(agent_type, host) {
        Ok(Ok(a)) => a,
        Ok(Err(platform_arch)) => {
            on_progress(AcpBinaryProgress {
                agent_type: agent_type.to_string(),
                status: "unsupported-platform".to_string(),
                downloaded_bytes: None,
                total_bytes: None,
                percent: None,
                platform_arch: Some(platform_arch.clone()),
                version: None,
                current: None,
                required: None,
                command: None,
                error: None,
            });
            return AcpBinaryInstallOutcome {
                agent_type: agent_type.to_string(),
                success: false,
                command: None,
                install_path: None,
                version: None,
                error: Some(format!(
                    "Managed runtime '{agent_type}' is not available for this platform ({platform_arch})"
                )),
            };
        }
        Err(err) => {
            return AcpBinaryInstallOutcome {
                agent_type: agent_type.to_string(),
                success: false,
                command: None,
                install_path: None,
                version: None,
                error: Some(err),
            };
        }
    };

    if crate::node_runtime::EMBEDDED
        && archive.is_node_package
        && let Err(err) = crate::node_runtime::ensure(install_root, source, proxy_url)
    {
        return AcpBinaryInstallOutcome {
            agent_type: agent_type.to_owned(),
            success: false,
            command: None,
            install_path: None,
            version: None,
            error: Some(err.message),
        };
    }
    if let Some((current, required)) = check_host_node_compat(archive.min_node_version.as_deref()) {
        on_progress(AcpBinaryProgress {
            agent_type: agent_type.to_string(),
            status: "incompatible-host".to_string(),
            downloaded_bytes: None,
            total_bytes: None,
            percent: None,
            platform_arch: Some(archive.platform_arch.clone()),
            version: Some(archive.version.clone()),
            current: Some(current.clone()),
            required: Some(required.clone()),
            command: None,
            error: None,
        });
        return AcpBinaryInstallOutcome {
            agent_type: agent_type.to_string(),
            success: false,
            command: None,
            install_path: None,
            version: None,
            error: Some(format!(
                "{} requires Node >={required}; current Node is {current}",
                archive.runtime_name
            )),
        };
    }

    let key = format!(
        "{}:{}:{}",
        archive.runtime_name, archive.version, archive.platform_arch
    );

    let (slot, is_owner) = {
        let mut map = registry.entries.lock().expect("in-flight lock");
        if let Some(existing) = map.get(&key) {
            (Arc::clone(existing), false)
        } else {
            let created = Arc::new((
                Mutex::new(InFlightState {
                    done: false,
                    outcome: None,
                    listeners: Vec::new(),
                    phase: "downloading".to_string(),
                    percent: None,
                }),
                Condvar::new(),
            ));
            map.insert(key.clone(), Arc::clone(&created));
            registry
                .failed_runtimes
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .remove(archive.runtime_name);
            (created, true)
        }
    };

    if !is_owner {
        let (tx, rx) = std::sync::mpsc::channel::<AcpBinaryProgress>();
        let listener: Arc<dyn Fn(AcpBinaryProgress) + Send + Sync> =
            Arc::new(move |ev: AcpBinaryProgress| {
                lody_telemetry::ResultObserveExt::log_trace_if_err(
                    tx.send(ev),
                    "managed_runtime.progress_send",
                );
            });
        {
            let mut st = slot.0.lock().expect("slot lock");
            if !st.done {
                st.listeners.push(listener);
            }
        }
        loop {
            while let Ok(ev) = rx.try_recv() {
                on_progress(ev);
            }
            let st = slot.0.lock().expect("slot lock");
            if st.done {
                let outcome = st.outcome.clone().unwrap_or(AcpBinaryInstallOutcome {
                    agent_type: agent_type.to_string(),
                    success: false,
                    command: None,
                    install_path: None,
                    version: None,
                    error: Some("in-flight install completed without outcome".to_string()),
                });
                drop(st);
                while let Ok(ev) = rx.try_recv() {
                    on_progress(ev);
                }
                return outcome;
            }
            drop(
                slot.1
                    .wait_timeout(st, Duration::from_millis(100))
                    .expect("slot condvar"),
            );
        }
    }

    let emit = |ev: AcpBinaryProgress| {
        let next_phase = match ev.status.as_str() {
            "downloading" => Some("downloading"),
            "verifying" => Some("verifying"),
            "extracting" => Some("extracting"),
            "publishing" | "installed" | "complete" => Some("publishing"),
            _ => None,
        };
        let listeners = {
            let mut st = slot.0.lock().expect("slot lock");
            if let Some(phase) = next_phase {
                st.phase = phase.to_string();
                st.percent = ev.percent;
            }
            st.listeners.clone()
        };
        on_progress(ev.clone());
        for l in listeners {
            l(ev.clone());
        }
    };

    lody_telemetry::tracing::info!(
        agent_type = agent_type,
        version = %archive.version,
        platform_arch = %archive.platform_arch,
        "starting managed acp binary install"
    );
    let outcome = match run_install_uncached(
        source,
        install_root,
        proxy_url,
        agent_type,
        &archive,
        registry.clock.as_ref(),
        registry.ids.as_ref(),
        cancel,
        &emit,
    ) {
        Ok(ok) => {
            registry
                .failed_runtimes
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .remove(archive.runtime_name);
            lody_telemetry::tracing::info!(
                agent_type = agent_type,
                version = %archive.version,
                "managed acp binary installed"
            );
            ok
        }
        Err(err) => {
            registry
                .failed_runtimes
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .insert(archive.runtime_name.to_string());
            lody_telemetry::tracing::warn!(
                agent_type = agent_type,
                version = %archive.version,
                error = %err.message,
                "managed acp binary install failed"
            );
            emit(AcpBinaryProgress {
                agent_type: agent_type.to_string(),
                status: "error".to_string(),
                downloaded_bytes: None,
                total_bytes: Some(archive.size),
                percent: None,
                platform_arch: Some(archive.platform_arch.clone()),
                version: Some(archive.version.clone()),
                current: None,
                required: None,
                command: None,
                error: Some(err.message.clone()),
            });
            AcpBinaryInstallOutcome {
                agent_type: agent_type.to_string(),
                success: false,
                command: None,
                install_path: None,
                version: None,
                error: Some(err.message),
            }
        }
    };

    {
        let mut st = slot.0.lock().expect("slot lock");
        st.done = true;
        st.outcome = Some(outcome.clone());
        st.listeners.clear();
        slot.1.notify_all();
    }
    registry
        .entries
        .lock()
        .expect("in-flight lock")
        .remove(&key);
    outcome
}

#[cfg(test)]
#[path = "managed_runtime_tests.rs"]
mod tests;
