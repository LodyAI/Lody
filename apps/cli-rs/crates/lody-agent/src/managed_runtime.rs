use lody_ports::{
    AcpBinaryInstallOutcome, AcpBinaryProgress, AcpBinaryStatus, ClockPort, IdGeneratorPort,
    ManagedArtifactSource, PortError, PortErrorKind, PortResult, SequentialIdGenerator,
    VirtualClock, encode_uri_component,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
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

pub(crate) fn pi_extensions_supported() -> bool {
    serde_json::from_str::<NodePackageManifest>(PI_MANIFEST_JSON)
        .ok()
        .is_some_and(|manifest| manifest.pi_extensions_protocol_version == Some(1))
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
}

type InFlightSlot = Arc<(Mutex<InFlightState>, Condvar)>;

#[derive(Clone)]
pub(crate) struct InFlightRegistry {
    entries: Arc<Mutex<BTreeMap<String, InFlightSlot>>>,
    clock: Arc<dyn ClockPort>,
    ids: Arc<dyn IdGeneratorPort>,
}

impl Default for InFlightRegistry {
    fn default() -> Self {
        Self {
            entries: Arc::new(Mutex::new(BTreeMap::new())),
            clock: Arc::new(VirtualClock::default()),
            ids: Arc::new(SequentialIdGenerator::default()),
        }
    }
}

impl InFlightRegistry {
    pub(crate) fn with_effects(clock: Arc<dyn ClockPort>, ids: Arc<dyn IdGeneratorPort>) -> Self {
        Self {
            entries: Arc::new(Mutex::new(BTreeMap::new())),
            clock,
            ids,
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

fn sha256_file_hex_and_size(path: &Path) -> PortResult<(String, u64)> {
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

fn detect_host_node_version() -> Option<String> {
    let output = Command::new("node").arg("--version").output().ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let normalized = text.trim_start_matches('v').to_string();
    if parse_semver_triple(&normalized).is_some() {
        Some(normalized)
    } else {
        None
    }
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
    let current = detect_host_node_version().unwrap_or_else(|| "0.0.0".to_string());
    if node_version_at_least(&current, required) {
        None
    } else {
        Some((current, required.to_string()))
    }
}

pub(crate) fn query_acp_binary_status(install_root: &Path, agent_type: &str) -> AcpBinaryStatus {
    query_acp_binary_status_with_host(install_root, agent_type, current_host_target())
}

fn query_acp_binary_status_with_host(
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
            current: None,
            required: None,
            error: None,
        };
    }

    if let Some(fallback) = find_reusable_installation(install_root, &archive)
        && check_host_node_compat(fallback.min_node_version.as_deref()).is_none()
    {
        let cmd_str = fallback.command.to_string_lossy().into_owned();
        return AcpBinaryStatus {
            agent_type: agent_type.to_string(),
            status: "installed".to_string(),
            command: Some(cmd_str.clone()),
            install_path: Some(cmd_str),
            platform_arch: Some(fallback.platform_arch),
            version: Some(fallback.version),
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
            current: Some(current),
            required: Some(required),
            error: None,
        };
    }

    AcpBinaryStatus {
        agent_type: agent_type.to_string(),
        status: "not-installed".to_string(),
        command: None,
        install_path: None,
        platform_arch: Some(archive.platform_arch),
        version: Some(archive.version),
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

fn mark_executable(path: &Path) {
    #[cfg(unix)]
    {
        use lody_telemetry::ResultObserveExt as _;
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o755))
            .log_debug_if_err("managed_runtime.chmod_executable");
    }
    #[cfg(not(unix))]
    {
        drop(path);
    }
}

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
    #[cfg(not(unix))]
    {
        drop((install_root, runtime_name, cmd_path));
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

fn download_archive(
    base_url: &str,
    proxy_url: Option<&str>,
    agent_type: &str,
    archive: &ResolvedArchive,
    part_path: &Path,
    clock: &dyn ClockPort,
    emit: &dyn Fn(AcpBinaryProgress),
) -> PortResult<()> {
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
    emit: &dyn Fn(AcpBinaryProgress),
) -> PortResult<AcpBinaryInstallOutcome> {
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
        base_url, proxy_url, agent_type, archive, &part_path, clock, emit,
    )?;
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
        on_progress,
    )
}

fn install_acp_binary_deduped_with_host(
    registry: &InFlightRegistry,
    source: &ManagedArtifactSource,
    install_root: &Path,
    proxy_url: Option<&str>,
    agent_type: &str,
    host: HostTarget<'_>,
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
                }),
                Condvar::new(),
            ));
            map.insert(key.clone(), Arc::clone(&created));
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
        on_progress(ev.clone());
        let listeners = {
            let st = slot.0.lock().expect("slot lock");
            st.listeners.clone()
        };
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
        &emit,
    ) {
        Ok(ok) => {
            lody_telemetry::tracing::info!(
                agent_type = agent_type,
                version = %archive.version,
                "managed acp binary installed"
            );
            ok
        }
        Err(err) => {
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
mod tests {
    use super::*;

    fn linux_host(arch: &'static str, is_musl: bool) -> HostTarget<'static> {
        HostTarget {
            platform: "linux",
            arch,
            is_musl,
        }
    }

    #[test]
    fn resolves_musl_archives_only_for_claude_code_and_antigravity_on_linux_musl() {
        let claude_manifest: MultiPlatformManifest =
            serde_json::from_str(CLAUDE_MANIFEST_JSON).unwrap();
        let agy_manifest: MultiPlatformManifest =
            serde_json::from_str(ANTIGRAVITY_MANIFEST_JSON).unwrap();

        for (agent, arch, expected_key, expected_file) in [
            (
                "claude",
                "x64",
                "linux-x64-musl",
                claude_manifest.artifacts["linux-x64-musl"]
                    .file_name
                    .as_str(),
            ),
            (
                "claude-code",
                "arm64",
                "linux-arm64-musl",
                claude_manifest.artifacts["linux-arm64-musl"]
                    .file_name
                    .as_str(),
            ),
            (
                "antigravity",
                "x64",
                "linux-x64-musl",
                agy_manifest.artifacts["linux-x64-musl"].file_name.as_str(),
            ),
            (
                "antigravity",
                "arm64",
                "linux-arm64-musl",
                agy_manifest.artifacts["linux-arm64-musl"]
                    .file_name
                    .as_str(),
            ),
        ] {
            let resolved = resolve_archive_with_host(agent, linux_host(arch, true))
                .expect("known agent")
                .expect("musl archive present");
            assert_eq!(resolved.platform_arch, expected_key);
            assert_eq!(resolved.file_name, expected_file);
        }

        // Non-musl Linux keeps glibc archive keys.
        let claude_glibc = resolve_archive_with_host("claude-code", linux_host("x64", false))
            .unwrap()
            .unwrap();
        assert_eq!(claude_glibc.platform_arch, "linux-x64");
        assert_eq!(
            claude_glibc.file_name,
            claude_manifest.artifacts["linux-x64"].file_name
        );

        let agy_glibc = resolve_archive_with_host("antigravity", linux_host("arm64", false))
            .unwrap()
            .unwrap();
        assert_eq!(agy_glibc.platform_arch, "linux-arm64");
        assert_eq!(
            agy_glibc.file_name,
            agy_manifest.artifacts["linux-arm64"].file_name
        );

        // Other runtimes are unaffected by musl host detection.
        for (agent, expected_platform) in [
            ("codex", "linux-x64"),
            ("grok", "linux-x64"),
            ("grok-build", "linux-arm64"),
            ("devin", "linux-x64"),
            ("pi", "node"),
            ("kimi", "node"),
            ("kimi-code", "node"),
        ] {
            let arch = if agent == "grok-build" {
                "arm64"
            } else {
                "x64"
            };
            let resolved = resolve_archive_with_host(agent, linux_host(arch, true))
                .unwrap()
                .unwrap();
            assert_eq!(
                resolved.platform_arch, expected_platform,
                "{agent} must not append -musl"
            );
        }

        // Non-Linux hosts never select -musl even if is_musl flag were set.
        for (platform, arch, expected) in [
            ("darwin", "arm64", "darwin-arm64"),
            ("darwin", "x64", "darwin-x64"),
            ("win32", "x64", "win32-x64"),
            ("win32", "arm64", "win32-arm64"),
        ] {
            let resolved = resolve_archive_with_host(
                "claude-code",
                HostTarget {
                    platform,
                    arch,
                    is_musl: true,
                },
            )
            .unwrap()
            .unwrap();
            assert_eq!(resolved.platform_arch, expected);
        }
    }

    #[test]
    fn missing_manifest_entry_or_unsupported_platform_returns_unsupported_without_glibc_fallback() {
        let partial_manifest = r#"{
            "version": "9.9.9",
            "artifacts": {
                "linux-x64": {
                    "fileName": "claude-linux-x64.tar.zst",
                    "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                    "size": 1234
                }
            }
        }"#;
        let missing_musl = resolve_multi_platform_archive(
            "claude-code",
            partial_manifest,
            "claude",
            1,
            linux_host("x64", true),
        )
        .expect("valid manifest json")
        .expect_err("musl must not fall back to glibc linux-x64");
        assert_eq!(missing_musl, "linux-x64-musl");

        // Unsupported OS/arch report `<platform>-<arch>` without `-musl` suffix, matching TS.
        for (agent, host, expected) in [
            (
                "claude-code",
                HostTarget {
                    platform: "freebsd",
                    arch: "x64",
                    is_musl: true,
                },
                "freebsd-x64",
            ),
            ("claude-code", linux_host("riscv64", true), "linux-riscv64"),
            ("pi", linux_host("riscv64", true), "linux-riscv64"),
        ] {
            let err_plat = resolve_archive_with_host(agent, host)
                .unwrap()
                .expect_err("expected unsupported platform");
            assert_eq!(err_plat, expected);
        }

        // `kimi-code` remains platform-independent (`node`) across unsupported hosts, matching TS.
        let kimi = resolve_archive_with_host(
            "kimi-code",
            HostTarget {
                platform: "freebsd",
                arch: "riscv64",
                is_musl: false,
            },
        )
        .unwrap()
        .unwrap();
        assert_eq!(kimi.platform_arch, "node");
    }

    #[test]
    fn detects_linux_musl_from_proc_maps_and_rootfs_without_false_positives() {
        let temp = tempfile::tempdir().unwrap();

        // 1. Dynamic musl binary via /proc/self/maps.
        let musl_maps = "7f000000-7f001000 r-xp 00000000 08:01 123 /lib/ld-musl-x86_64.so.1\n";
        assert!(detect_linux_musl(
            Some(musl_maps),
            temp.path(),
            "x64",
            false
        ));

        // 2. Alpine with gcompat maps both ld-musl and ld-linux -> still musl.
        let gcompat_maps = concat!(
            "7f000000-7f001000 r-xp 00000000 08:01 123 /lib/ld-musl-x86_64.so.1\n",
            "7f002000-7f003000 r-xp 00000000 08:01 124 /lib/ld-linux-x86-64.so.2\n",
        );
        assert!(detect_linux_musl(
            Some(gcompat_maps),
            temp.path(),
            "x64",
            false
        ));

        // 3. Dynamic glibc binary (including upgraded `(deleted)` suffix) -> not musl.
        let glibc_maps =
            "7f000000-7f001000 r-xp 00000000 08:01 123 /lib/x86_64-linux-gnu/libc.so.6 (deleted)\n";
        assert!(!detect_linux_musl(
            Some(glibc_maps),
            temp.path(),
            "x64",
            true
        ));

        // 4. Static musl-compiled binary on Ubuntu glibc with `apt install musl` present -> glibc.
        let ubuntu_root = temp.path().join("ubuntu-with-musl-pkg");
        fs::create_dir_all(ubuntu_root.join("lib/x86_64-linux-gnu")).unwrap();
        fs::create_dir_all(ubuntu_root.join("lib64")).unwrap();
        fs::write(ubuntu_root.join("lib/x86_64-linux-gnu/libc.so.6"), b"").unwrap();
        fs::write(ubuntu_root.join("lib64/ld-linux-x86-64.so.2"), b"").unwrap();
        fs::write(ubuntu_root.join("lib/ld-musl-x86_64.so.1"), b"").unwrap();
        assert!(!detect_linux_musl(Some(""), &ubuntu_root, "x64", true));

        // 5. Static binary on Alpine rootfs (even with gcompat ld-linux) -> musl.
        let alpine_root = temp.path().join("alpine");
        fs::create_dir_all(alpine_root.join("etc")).unwrap();
        fs::create_dir_all(alpine_root.join("lib64")).unwrap();
        fs::write(alpine_root.join("etc/alpine-release"), b"3.20.0\n").unwrap();
        fs::write(alpine_root.join("lib64/ld-linux-x86-64.so.2"), b"").unwrap();
        assert!(detect_linux_musl(None, &alpine_root, "x64", false));

        // 6. Minimal musl rootfs without /etc/alpine-release -> musl.
        let minimal_musl = temp.path().join("minimal-musl");
        fs::create_dir_all(minimal_musl.join("lib")).unwrap();
        fs::write(minimal_musl.join("lib/ld-musl-aarch64.so.1"), b"").unwrap();
        assert!(detect_linux_musl(None, &minimal_musl, "arm64", false));

        // 7. Empty rootfs + no proc_maps falls back to compile-time target_env.
        let empty_root = temp.path().join("empty");
        fs::create_dir_all(&empty_root).unwrap();
        assert!(detect_linux_musl(None, &empty_root, "x64", true));
        assert!(!detect_linux_musl(None, &empty_root, "x64", false));
    }

    #[test]
    fn status_and_offline_install_use_musl_cache_slot_without_glibc_cross_contamination() {
        let temp = tempfile::tempdir().unwrap();
        let install_root = temp.path().join("agent-binaries");
        let manifest: MultiPlatformManifest = serde_json::from_str(CLAUDE_MANIFEST_JSON).unwrap();
        let glibc_entry = &manifest.artifacts["linux-x64"];
        let musl_entry = &manifest.artifacts["linux-x64-musl"];

        // Seed only a glibc `linux-x64` installation under install_root.
        let glibc_dir = install_root
            .join("claude-code")
            .join(&manifest.version)
            .join("linux-x64");
        fs::create_dir_all(&glibc_dir).unwrap();
        fs::write(glibc_dir.join("claude"), b"glibc-bin").unwrap();
        fs::write(glibc_dir.join(COMPLETE_MARKER), b"").unwrap();
        fs::write(
            glibc_dir.join("metadata.json"),
            serde_json::to_vec(&InstallMetadataV1 {
                schema_version: 1,
                runtime_name: "claude-code".to_string(),
                runtime_version: manifest.version.clone(),
                platform_arch: "linux-x64".to_string(),
                command: "claude".to_string(),
                min_node_version: None,
                archive_sha256: glibc_entry.sha256.clone(),
                archive_size: glibc_entry.size,
                installed_at: "2026-01-01T00:00:00Z".to_string(),
            })
            .unwrap(),
        )
        .unwrap();

        // A musl host must NOT reuse the glibc installation.
        let musl_status =
            query_acp_binary_status_with_host(&install_root, "claude", linux_host("x64", true));
        assert_eq!(musl_status.status, "not-installed");
        assert_eq!(musl_status.platform_arch.as_deref(), Some("linux-x64-musl"));

        // Offline bundle lookup on musl must demand `linux-x64-musl/<fileName>`.
        let bundle_dir = temp.path().join("offline-bundle");
        let reg = InFlightRegistry::default();
        let outcome = install_acp_binary_deduped_with_host(
            &reg,
            &ManagedArtifactSource::OfflineBundle {
                bundle_dir: bundle_dir.clone(),
            },
            &install_root,
            None,
            "claude",
            linux_host("x64", true),
            &|_| {},
        );
        assert!(!outcome.success);
        let err = outcome.error.expect("offline bundle error");
        assert!(err.contains("linux-x64-musl"), "{err}");
        assert!(err.contains(&musl_entry.file_name), "{err}");

        // Seeding `linux-x64-musl` resolves cleanly to the musl command.
        let musl_dir = install_root
            .join("claude-code")
            .join(&manifest.version)
            .join("linux-x64-musl");
        fs::create_dir_all(&musl_dir).unwrap();
        fs::write(musl_dir.join("claude"), b"musl-bin").unwrap();
        fs::write(musl_dir.join(COMPLETE_MARKER), b"").unwrap();
        fs::write(
            musl_dir.join("metadata.json"),
            serde_json::to_vec(&InstallMetadataV1 {
                schema_version: 1,
                runtime_name: "claude-code".to_string(),
                runtime_version: manifest.version.clone(),
                platform_arch: "linux-x64-musl".to_string(),
                command: "claude".to_string(),
                min_node_version: None,
                archive_sha256: musl_entry.sha256.clone(),
                archive_size: musl_entry.size,
                installed_at: "2026-01-01T00:00:00Z".to_string(),
            })
            .unwrap(),
        )
        .unwrap();

        let musl_installed =
            query_acp_binary_status_with_host(&install_root, "claude", linux_host("x64", true));
        assert_eq!(musl_installed.status, "installed");
        assert_eq!(
            musl_installed.platform_arch.as_deref(),
            Some("linux-x64-musl")
        );
        assert_eq!(
            musl_installed.command.as_deref(),
            Some(musl_dir.join("claude").to_string_lossy().as_ref())
        );

        // Unsupported platform emits `unsupported-platform` and fails install explicitly.
        let events = Mutex::new(Vec::new());
        let unsupported_out = install_acp_binary_deduped_with_host(
            &reg,
            &ManagedArtifactSource::Disabled,
            &install_root,
            None,
            "claude",
            linux_host("riscv64", true),
            &|ev| events.lock().expect("events lock").push(ev),
        );
        assert!(!unsupported_out.success);
        let events = events.into_inner().expect("events inner");
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].status, "unsupported-platform");
        assert_eq!(events[0].platform_arch.as_deref(), Some("linux-riscv64"));
    }
}
