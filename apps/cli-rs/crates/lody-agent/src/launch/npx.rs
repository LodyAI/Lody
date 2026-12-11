use lody_ports::{AcpFailure, MissingRuntime};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const DEFAULT_NPX_STARTUP_MAX_ATTEMPTS: usize = 3;
pub const NPX_CACHE_MODE_ARG: &str = "--prefer-offline";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NpxPackageSpec {
    pub name: String,
    pub version: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NpxInstallProblemReason {
    RootPackageJsonMissing,
    RootPackageJsonInvalid,
    PackageJsonMissing,
    PackageJsonInvalid,
    PackageVersionMismatch,
    PackageBinMissing,
    PackageBinTargetMissing,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NpxInstallProblem {
    pub dir: PathBuf,
    pub reason: NpxInstallProblemReason,
    pub path: Option<PathBuf>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NpxInstallState {
    Ready {
        dirs: Vec<PathBuf>,
        resolved_version: Option<String>,
    },
    Missing,
    Broken {
        dirs: Vec<PathBuf>,
        problems: Vec<NpxInstallProblem>,
    },
}

pub fn is_npx_command(command: &Path) -> bool {
    let raw = command.to_string_lossy();
    let normalized = raw.trim().replace('\\', "/");
    let base = normalized
        .rsplit('/')
        .next()
        .unwrap_or(&normalized)
        .to_ascii_lowercase();
    matches!(base.as_str(), "npx" | "npx.cmd" | "npx.exe")
}

pub fn get_lody_npm_cache_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("npm-cache")
}

pub fn get_configured_npm_cache_dir(env: &BTreeMap<String, String>) -> Option<PathBuf> {
    env.get("npm_config_cache")
        .or_else(|| env.get("NPM_CONFIG_CACHE"))
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}

pub fn get_configured_npx_cache_root(env: &BTreeMap<String, String>) -> Option<PathBuf> {
    get_configured_npm_cache_dir(env).map(|dir| dir.join("_npx"))
}

pub fn with_lody_npm_cache_for_npx(
    command: &Path,
    env: &mut BTreeMap<String, String>,
    data_dir: &Path,
) {
    if !is_npx_command(command) {
        return;
    }
    let cache = get_lody_npm_cache_dir(data_dir);
    let cache_str = cache.to_string_lossy().into_owned();
    env.insert("npm_config_cache".to_string(), cache_str.clone());
    env.insert("NPM_CONFIG_CACHE".to_string(), cache_str);
}

pub fn parse_npx_package_spec(spec: &str) -> Option<NpxPackageSpec> {
    let at = spec.rfind('@')?;
    if at == 0 {
        return None;
    }
    let name = spec[..at].trim();
    let version = spec[at + 1..].trim();
    if name.is_empty() || version.is_empty() {
        return None;
    }
    Some(NpxPackageSpec {
        name: name.to_string(),
        version: version.to_string(),
    })
}

pub fn parse_npx_package_spec_from_args(args: &[String]) -> Option<NpxPackageSpec> {
    let yes_idx = args.iter().position(|a| a == "-y" || a == "--yes")?;
    if let Some(next) = args.get(yes_idx + 1)
        && let Some(spec) = parse_npx_package_spec(next)
    {
        return Some(spec);
    }
    let mut idx = 0;
    while idx < args.len() {
        let arg = &args[idx];
        if arg == "--package" || arg == "-p" {
            if let Some(next) = args.get(idx + 1)
                && let Some(spec) = parse_npx_package_spec(next)
            {
                return Some(spec);
            }
            idx += 2;
            continue;
        }
        if let Some(rest) = arg.strip_prefix("--package=")
            && let Some(spec) = parse_npx_package_spec(rest)
        {
            return Some(spec);
        }
        idx += 1;
    }
    None
}

pub fn is_exact_semver(version: &str) -> bool {
    let core_and_rest = version.split(['-', '+']).next().unwrap_or("");
    let mut parts = core_and_rest.split('.');
    let Some(maj) = parts.next() else {
        return false;
    };
    let Some(min) = parts.next() else {
        return false;
    };
    let Some(pat) = parts.next() else {
        return false;
    };
    if parts.next().is_some() {
        return false;
    }
    !maj.is_empty()
        && maj.bytes().all(|b| b.is_ascii_digit())
        && !min.is_empty()
        && min.bytes().all(|b| b.is_ascii_digit())
        && !pat.is_empty()
        && pat.bytes().all(|b| b.is_ascii_digit())
}

fn is_dist_tag(version: &str) -> bool {
    let mut chars = version.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphabetic()
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

fn package_subpath(package_name: &str) -> PathBuf {
    let mut out = PathBuf::new();
    for part in package_name.split('/') {
        if !part.is_empty() {
            out.push(part);
        }
    }
    out
}

fn record_has_package_version(root_pkg: &Value, package_name: &str, version: &str) -> bool {
    if let Some(packages) = root_pkg
        .get("_npx")
        .and_then(|n| n.get("packages"))
        .and_then(Value::as_array)
    {
        let expected = format!("{package_name}@{version}");
        return packages
            .iter()
            .any(|v| v.as_str() == Some(expected.as_str()));
    }
    if let Some(dep_ver) = root_pkg
        .get("dependencies")
        .and_then(|d| d.get(package_name))
        .and_then(Value::as_str)
        .map(str::trim)
    {
        return dep_ver == version
            || dep_ver == format!("^{version}")
            || dep_ver == format!("~{version}");
    }
    false
}

fn resolve_package_bin_targets(pkg_json: &Value, package_dir: &Path) -> Vec<PathBuf> {
    match pkg_json.get("bin") {
        Some(Value::String(rel)) if !rel.trim().is_empty() => vec![package_dir.join(rel.trim())],
        Some(Value::Object(map)) => map
            .values()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|rel| package_dir.join(rel))
            .collect(),
        _ => Vec::new(),
    }
}

pub fn get_npx_cache_roots(env: &BTreeMap<String, String>, data_dir: &Path) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let mut seen = BTreeSet::new();
    if let Some(configured) = get_configured_npx_cache_root(env)
        && seen.insert(configured.clone())
    {
        roots.push(configured);
    }
    let lody_root = get_lody_npm_cache_dir(data_dir).join("_npx");
    if seen.insert(lody_root.clone()) {
        roots.push(lody_root);
    }
    roots
}

pub fn inspect_npx_install_state(
    package_name: &str,
    version: &str,
    roots: &[PathBuf],
) -> NpxInstallState {
    let mut ready_dirs = Vec::new();
    let mut ready_versions = BTreeSet::new();
    let mut problems = Vec::new();

    for root in roots {
        let Ok(entries) = fs::read_dir(root) else {
            continue;
        };
        for entry in entries.flatten() {
            let dir = entry.path();
            if !dir.is_dir() {
                continue;
            }
            let root_pkg_path = dir.join("package.json");
            let pkg_dir = dir.join("node_modules").join(package_subpath(package_name));
            let pkg_json_path = pkg_dir.join("package.json");
            let has_root = root_pkg_path.exists();
            let has_pkg = pkg_json_path.exists();

            let mut root_pkg: Option<Value> = None;
            let mut root_problem: Option<NpxInstallProblem> = None;
            if has_root {
                match fs::read_to_string(&root_pkg_path)
                    .ok()
                    .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                    .filter(Value::is_object)
                {
                    Some(v) => root_pkg = Some(v),
                    None => {
                        root_problem = Some(NpxInstallProblem {
                            dir: dir.clone(),
                            reason: NpxInstallProblemReason::RootPackageJsonInvalid,
                            path: Some(root_pkg_path.clone()),
                            message: Some("invalid root package.json".to_string()),
                        });
                    }
                }
            } else if has_pkg {
                root_problem = Some(NpxInstallProblem {
                    dir: dir.clone(),
                    reason: NpxInstallProblemReason::RootPackageJsonMissing,
                    path: Some(root_pkg_path.clone()),
                    message: None,
                });
            }

            let root_refs_pkg = root_pkg
                .as_ref()
                .is_some_and(|v| record_has_package_version(v, package_name, version));
            if !root_refs_pkg && !has_pkg {
                continue;
            }

            if !has_pkg {
                problems.push(NpxInstallProblem {
                    dir,
                    reason: NpxInstallProblemReason::PackageJsonMissing,
                    path: Some(pkg_json_path),
                    message: None,
                });
                continue;
            }

            let pkg_val = match fs::read_to_string(&pkg_json_path)
                .ok()
                .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                .filter(Value::is_object)
            {
                Some(v) => v,
                None => {
                    if let Some(rp) = root_problem {
                        problems.push(rp);
                    }
                    problems.push(NpxInstallProblem {
                        dir,
                        reason: NpxInstallProblemReason::PackageJsonInvalid,
                        path: Some(pkg_json_path),
                        message: Some("invalid package.json".to_string()),
                    });
                    continue;
                }
            };

            let installed_ver = pkg_val.get("version").and_then(Value::as_str).unwrap_or("");
            let is_tagged = root_refs_pkg && is_dist_tag(version) && is_exact_semver(installed_ver);
            if installed_ver != version && !is_tagged {
                if root_refs_pkg {
                    problems.push(NpxInstallProblem {
                        dir,
                        reason: NpxInstallProblemReason::PackageVersionMismatch,
                        path: Some(pkg_json_path),
                        message: Some(format!("expected {version}, found {installed_ver}")),
                    });
                }
                continue;
            }

            if let Some(rp) = root_problem {
                problems.push(rp);
                continue;
            }

            let bin_targets = resolve_package_bin_targets(&pkg_val, &pkg_dir);
            if bin_targets.is_empty() {
                problems.push(NpxInstallProblem {
                    dir,
                    reason: NpxInstallProblemReason::PackageBinMissing,
                    path: Some(pkg_json_path),
                    message: None,
                });
                continue;
            }
            if !bin_targets.iter().any(|t| t.exists()) {
                problems.push(NpxInstallProblem {
                    dir,
                    reason: NpxInstallProblemReason::PackageBinTargetMissing,
                    path: bin_targets.into_iter().next(),
                    message: None,
                });
                continue;
            }

            ready_dirs.push(dir);
            if !installed_ver.is_empty() {
                ready_versions.insert(installed_ver.to_string());
            }
        }
    }

    if !problems.is_empty() {
        return NpxInstallState::Broken {
            dirs: problems
                .iter()
                .map(|p| p.dir.clone())
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect(),
            problems,
        };
    }
    if !ready_dirs.is_empty() {
        let resolved_version = if ready_versions.len() == 1 {
            ready_versions.into_iter().next()
        } else {
            None
        };
        return NpxInstallState::Ready {
            dirs: ready_dirs,
            resolved_version,
        };
    }
    NpxInstallState::Missing
}

fn normalize_dir_for_prefix(path: &Path) -> String {
    path.to_string_lossy()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_string()
}

fn purge_existing_dirs(dirs: &[PathBuf], allowed_roots: &[PathBuf]) -> Vec<PathBuf> {
    let allowed: Vec<String> = allowed_roots
        .iter()
        .map(|p| normalize_dir_for_prefix(p))
        .collect();
    let mut purged = Vec::new();
    let unique: BTreeSet<&PathBuf> = dirs.iter().collect();
    for dir in unique {
        if !allowed.is_empty() {
            let norm = normalize_dir_for_prefix(dir);
            let ok = allowed
                .iter()
                .any(|root| norm == *root || norm.starts_with(&format!("{root}/")));
            if !ok {
                continue;
            }
        }
        if dir.exists() && fs::remove_dir_all(dir).is_ok() {
            purged.push(dir.clone());
        }
    }
    purged
}

pub fn extract_npx_cache_dirs_from_text(text: &str) -> Vec<PathBuf> {
    let mut found = BTreeSet::new();
    for raw_token in
        text.split(|c: char| c.is_whitespace() || matches!(c, '\'' | '"' | '`' | '(' | ')'))
    {
        let normalized = raw_token.replace('\\', "/");
        if let Some(pos) = normalized.find("/_npx/") {
            let after = &normalized[pos + "/_npx/".len()..];
            let hash: String = after
                .chars()
                .take_while(|c| c.is_ascii_hexdigit())
                .collect();
            if !hash.is_empty() {
                let prefix = &raw_token[..pos + "/_npx/".len() + hash.len()];
                found.insert(PathBuf::from(prefix));
            }
        }
    }
    found.into_iter().collect()
}

pub fn find_npx_cache_dirs_for_package(
    package_name: &str,
    version: &str,
    roots: &[PathBuf],
) -> Vec<PathBuf> {
    let mut found = BTreeSet::new();
    let pkg_sub = package_subpath(package_name);
    for root in roots {
        let Ok(entries) = fs::read_dir(root) else {
            continue;
        };
        for entry in entries.flatten() {
            let dir = entry.path();
            if !dir.is_dir() {
                continue;
            }
            let pkg_json = dir.join("node_modules").join(&pkg_sub).join("package.json");
            if !pkg_json.exists() {
                continue;
            }
            let matches = fs::read_to_string(&pkg_json)
                .ok()
                .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                .and_then(|v| {
                    v.get("version")
                        .and_then(Value::as_str)
                        .map(|s| s == version)
                })
                .unwrap_or(true);
            if matches {
                found.insert(dir);
            }
        }
    }
    found.into_iter().collect()
}

pub fn purge_broken_npx_cache(
    package_name: &str,
    version: &str,
    hint_text: &str,
    roots: &[PathBuf],
    allowed_roots: &[PathBuf],
) -> Vec<PathBuf> {
    let mut candidates = extract_npx_cache_dirs_from_text(hint_text);
    candidates.extend(find_npx_cache_dirs_for_package(
        package_name,
        version,
        roots,
    ));
    purge_existing_dirs(&candidates, allowed_roots)
}

pub fn purge_lody_npm_cache(env: &BTreeMap<String, String>, data_dir: &Path) -> Vec<PathBuf> {
    let Some(configured) = get_configured_npm_cache_dir(env) else {
        return Vec::new();
    };
    let expected = get_lody_npm_cache_dir(data_dir);
    if normalize_dir_for_prefix(&configured) != normalize_dir_for_prefix(&expected) {
        return Vec::new();
    }
    let targets = [configured.join("_npx"), configured.join("_cacache")];
    purge_existing_dirs(&targets, &[configured])
}

pub fn is_likely_broken_npx_install(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    if lower.contains("_npx")
        && lower.contains("package.json")
        && (lower.contains("could not read package.json") || lower.contains("enoent"))
    {
        return true;
    }
    const SIGNATURES: [&str; 12] = [
        "ERR_MODULE_NOT_FOUND",
        "MODULE_NOT_FOUND",
        "Cannot find package",
        "Cannot find module",
        "Failed to locate",
        "no prebuilt binary for",
        "optional dependency was not installed",
        "could not determine executable to run",
        "ERR_UNSUPPORTED_DIR_IMPORT",
        "ERR_PACKAGE_PATH_NOT_EXPORTED",
        "ERR_INVALID_PACKAGE_TARGET",
        "ENOTEMPTY",
    ];
    SIGNATURES.iter().any(|sig| text.contains(sig))
}

pub fn is_likely_npm_cache_corruption(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    const CORRUPTION: [&str; 4] = [
        "eintegrity",
        "tarball data seems to be corrupted",
        "zlib: unexpected end of file",
        "invalid tar header",
    ];
    if CORRUPTION.iter().any(|sig| lower.contains(sig)) {
        return true;
    }
    let mentions_cache = lower.contains("_cacache")
        || lower.contains("npm cache")
        || lower.contains(".lody/npm-cache")
        || lower.contains(".lody\\npm-cache")
        || lower.contains(".lody-oss/npm-cache")
        || lower.contains(".lody-oss\\npm-cache")
        || lower.contains("npm-cache");
    if !mentions_cache {
        return false;
    }
    [
        "syscall rename",
        "eexist",
        "eacces",
        "eperm",
        "permission denied",
        "file exists",
    ]
    .iter()
    .any(|sig| lower.contains(sig))
}

fn is_likely_stale_npx_metadata(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("code etarget")
        || lower.contains("no matching version found for")
        || (lower.contains("code e404") && lower.contains("no match found for version"))
}

fn is_network_failure(text: &str) -> bool {
    let upper = text.to_ascii_uppercase();
    [
        "ENOTFOUND",
        "EAI_AGAIN",
        "ECONNREFUSED",
        "ECONNRESET",
        "ETIMEDOUT",
        "EHOSTUNREACH",
        "ENETUNREACH",
        "FETCH_ERROR",
    ]
    .iter()
    .any(|code| upper.contains(code))
}

fn prefer_online_npx_args(args: &[String]) -> Vec<String> {
    args.iter()
        .map(|arg| {
            if arg == NPX_CACHE_MODE_ARG {
                "--prefer-online".to_string()
            } else {
                arg.clone()
            }
        })
        .collect()
}

pub struct NpxStartupAttempt<'a> {
    pub attempt: usize,
    pub args: &'a [String],
    pub init_timeout: Duration,
}

pub struct NpxRecoveryOptions<'a> {
    pub command: &'a Path,
    pub args: &'a [String],
    pub env: &'a BTreeMap<String, String>,
    pub data_dir: &'a Path,
    pub normal_init_timeout: Duration,
    pub cold_init_timeout: Duration,
    pub max_attempts: usize,
    pub cache_roots: Option<Vec<PathBuf>>,
    pub can_retry_offline_after_failure: bool,
}

fn describe_failure_with_stderr(failure: &AcpFailure, stderr_tail: &str) -> String {
    let trimmed = stderr_tail.trim();
    if trimmed.is_empty() {
        failure.to_string()
    } else {
        format!("{failure}\n{trimmed}")
    }
}

/// Runs an npx launch attempt with the 3-attempt recovery policy matching TS
/// `runNpxStartupWithRecovery`:
/// 1. Network failure on cached tagged install -> retry with `--offline`
/// 2. Cold exact-semver stale metadata (`ETARGET`/`E404`) -> retry with `--prefer-online`
/// 3. Cache corruption / broken `_npx` / cold initialize timeout -> purge Lody npm cache and retry
pub fn run_npx_startup_with_recovery<T, F>(
    opts: &NpxRecoveryOptions<'_>,
    mut attempt_fn: F,
) -> Result<T, AcpFailure>
where
    F: FnMut(NpxStartupAttempt<'_>) -> Result<T, (AcpFailure, String)>,
{
    let npx_spec = if is_npx_command(opts.command) {
        parse_npx_package_spec_from_args(opts.args)
    } else {
        None
    };
    let Some(spec) = npx_spec else {
        return attempt_fn(NpxStartupAttempt {
            attempt: 1,
            args: opts.args,
            init_timeout: opts.normal_init_timeout,
        })
        .map_err(|(err, _)| err);
    };

    let max_attempts = opts.max_attempts.max(1);
    let roots = opts
        .cache_roots
        .clone()
        .unwrap_or_else(|| get_npx_cache_roots(opts.env, opts.data_dir));
    let allowed_roots = roots.clone();
    let mut refresh_metadata_next = false;
    let mut metadata_refresh_attempted = false;
    let mut offline_fallback = false;

    let attempt_limit = max_attempts + usize::from(opts.can_retry_offline_after_failure);
    for attempt in 1..=attempt_limit {
        let mut install_state = inspect_npx_install_state(&spec.name, &spec.version, &roots);
        let mut install_was_cold = matches!(install_state, NpxInstallState::Missing);
        if let NpxInstallState::Broken { dirs, .. } = &install_state {
            let purged = purge_existing_dirs(dirs, &allowed_roots);
            install_was_cold = true;
            lody_telemetry::tracing::warn!(
                package = %spec.name,
                version = %spec.version,
                purged_count = purged.len(),
                attempt = attempt,
                max_attempts = max_attempts,
                "purged broken npx cache directories before startup"
            );
            install_state = inspect_npx_install_state(&spec.name, &spec.version, &roots);
        }

        let init_timeout = if install_was_cold {
            opts.normal_init_timeout.max(opts.cold_init_timeout)
        } else {
            opts.normal_init_timeout
        };
        let attempt_args: Vec<String> = if offline_fallback {
            let mut next = Vec::with_capacity(opts.args.len() + 1);
            next.push("--offline".to_string());
            next.extend(opts.args.iter().cloned());
            next
        } else if refresh_metadata_next {
            prefer_online_npx_args(opts.args)
        } else {
            opts.args.to_vec()
        };
        refresh_metadata_next = false;

        match attempt_fn(NpxStartupAttempt {
            attempt,
            args: &attempt_args,
            init_timeout,
        }) {
            Ok(val) => return Ok(val),
            Err((err, stderr_tail)) => {
                let hint = describe_failure_with_stderr(&err, &stderr_tail);
                if !offline_fallback
                    && (attempt < max_attempts || opts.can_retry_offline_after_failure)
                    && matches!(install_state, NpxInstallState::Ready { .. })
                    && is_dist_tag(&spec.version)
                    && !opts.args.iter().any(|a| a == NPX_CACHE_MODE_ARG)
                    && is_network_failure(&hint)
                {
                    offline_fallback = true;
                    lody_telemetry::tracing::warn!(
                        package = %spec.name,
                        "npm registry unavailable; retrying cached tag offline"
                    );
                    continue;
                }
                if attempt >= max_attempts {
                    return Err(err);
                }

                let should_refresh_metadata = install_was_cold
                    && !metadata_refresh_attempted
                    && opts.args.iter().any(|a| a == NPX_CACHE_MODE_ARG)
                    && is_exact_semver(&spec.version)
                    && is_likely_stale_npx_metadata(&hint);
                if should_refresh_metadata {
                    metadata_refresh_attempted = true;
                    refresh_metadata_next = true;
                    lody_telemetry::tracing::warn!(
                        package = %spec.name,
                        version = %spec.version,
                        next_attempt = attempt + 1,
                        "missing from cached npm metadata; retrying with --prefer-online"
                    );
                    continue;
                }

                let has_cache_corruption = is_likely_npm_cache_corruption(&hint);
                let is_cold_init_timeout = install_was_cold
                    && matches!(
                        &err,
                        AcpFailure::Timeout { operation, .. } if operation == "initialize"
                    );
                if has_cache_corruption || is_cold_init_timeout {
                    let broken_purged = purge_broken_npx_cache(
                        &spec.name,
                        &spec.version,
                        &hint,
                        &roots,
                        &allowed_roots,
                    );
                    let lody_purged = if has_cache_corruption && broken_purged.is_empty() {
                        purge_lody_npm_cache(opts.env, opts.data_dir)
                    } else {
                        Vec::new()
                    };
                    lody_telemetry::tracing::warn!(
                        package = %spec.name,
                        version = %spec.version,
                        purged_count = broken_purged.len() + lody_purged.len(),
                        next_attempt = attempt + 1,
                        "purged Lody npm cache after cold npx failure"
                    );
                    continue;
                }

                if is_likely_broken_npx_install(&hint) {
                    let purged = purge_broken_npx_cache(
                        &spec.name,
                        &spec.version,
                        &hint,
                        &roots,
                        &allowed_roots,
                    );
                    lody_telemetry::tracing::warn!(
                        package = %spec.name,
                        version = %spec.version,
                        purged_count = purged.len(),
                        next_attempt = attempt + 1,
                        "purged broken npx install cache dir"
                    );
                    continue;
                }

                return Err(err);
            }
        }
    }

    Err(AcpFailure::RuntimeMissing(MissingRuntime::Npx {
        detail: format!(
            "exhausted {max_attempts} npx startup attempts for {}@{}",
            spec.name, spec.version
        ),
    }))
}
