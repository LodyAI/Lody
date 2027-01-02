pub mod binary;
pub mod builtin;
pub mod deepseek;
pub mod env_pipeline;
pub mod magpie;
pub mod npx;
pub mod registry;

use crate::managed_runtime::InFlightRegistry;
use lody_ports::{
    AcpBinaryProgress, AcpFailure, AcpOp, AgentConfigRecord, ManagedArtifactSource, MissingRuntime,
};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const ACP_INIT_TIMEOUT: Duration = Duration::from_secs(120);
pub const ACP_COLD_NPX_INIT_TIMEOUT: Duration = Duration::from_secs(300);

pub struct LaunchRequest<'a> {
    pub(crate) registry: &'a InFlightRegistry,
    pub source: &'a ManagedArtifactSource,
    pub install_root: &'a Path,
    pub data_dir: Option<&'a Path>,
    pub proxy_url: Option<&'a str>,
    pub config: &'a AgentConfigRecord,
    pub base_env: &'a BTreeMap<String, String>,
    pub login_shell_env: Option<&'a BTreeMap<String, String>>,
    pub extra_args: &'a [String],
    pub cwd: Option<&'a Path>,
    pub magpie_gateway_url: Option<&'a str>,
    pub bundled_dist_dir: Option<&'a Path>,
    pub gh_shim_session_bin_root: Option<&'a Path>,
    pub binary_in_flight: binary::BinaryInFlightRegistry,
    pub binary_downloader: Option<binary::BinaryDownloader<'a>>,
    pub magpie_fetcher: Option<magpie::MagpieModelsFetcher<'a>>,
    pub dsh_node_resolver: Option<env_pipeline::DshNodeResolver<'a>>,
    pub on_progress: &'a (dyn Fn(AcpBinaryProgress) + Send + Sync),
}

impl<'a> LaunchRequest<'a> {
    pub(crate) fn new(
        registry: &'a InFlightRegistry,
        source: &'a ManagedArtifactSource,
        install_root: &'a Path,
        proxy_url: Option<&'a str>,
        config: &'a AgentConfigRecord,
        base_env: &'a BTreeMap<String, String>,
        on_progress: &'a (dyn Fn(AcpBinaryProgress) + Send + Sync),
    ) -> Self {
        Self {
            registry,
            source,
            install_root,
            data_dir: None,
            proxy_url,
            config,
            base_env,
            login_shell_env: None,
            extra_args: &[],
            cwd: None,
            magpie_gateway_url: None,
            bundled_dist_dir: None,
            gh_shim_session_bin_root: None,
            binary_in_flight: binary::BinaryInFlightRegistry::default(),
            binary_downloader: None,
            magpie_fetcher: None,
            dsh_node_resolver: None,
            on_progress,
        }
    }
}

#[derive(Debug, Clone)]
pub struct ResolvedLaunch {
    pub command: PathBuf,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub source_version: String,
    pub agent_identity_key: String,
    pub handshake_timeout: Duration,
    pub is_npx: bool,
    pub npx_package_spec: Option<npx::NpxPackageSpec>,
}

fn resolve_data_dir(req: &LaunchRequest<'_>, home_dir: Option<&Path>) -> PathBuf {
    if let Some(dir) = req.data_dir {
        return dir.to_path_buf();
    }
    if let Some(raw) = req
        .base_env
        .get("LODY_DATA_DIR")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        return PathBuf::from(raw);
    }
    if let Some(parent) = req.install_root.parent()
        && !parent.as_os_str().is_empty()
    {
        return parent.to_path_buf();
    }
    match home_dir {
        Some(h) => h.join(".lody-oss"),
        None => PathBuf::from(".lody-oss"),
    }
}

fn exe_relative_dist_dirs(exe: &Path, include_dist_dev: bool) -> Vec<PathBuf> {
    let Some(dir) = exe.parent() else {
        return Vec::new();
    };
    let mut dirs = vec![dir.to_path_buf(), dir.join("dist")];
    if let Some(p1) = dir.parent() {
        dirs.push(p1.to_path_buf());
        dirs.push(p1.join("dist"));
    }
    let push_cli_dirs = |dirs: &mut Vec<PathBuf>, base: &Path| {
        dirs.push(base.join("cli").join("dist"));
        if include_dist_dev {
            dirs.push(base.join("cli").join("dist-dev"));
        }
    };
    // The resolved script is executed with Node, so installed binaries must not
    // probe arbitrary higher ancestors (e.g. C:\cli\dist or ~/cli/dist). Keep the
    // two generic levels from main, and only walk deeper when anchored inside a
    // `cli-rs` source checkout (covering nested CARGO_TARGET_DIR, target-triple,
    // and deps/ test layouts).
    for ancestor in dir.ancestors().skip(2).take(2) {
        push_cli_dirs(&mut dirs, ancestor);
    }
    if let Some(apps_dir) = dir
        .ancestors()
        .find(|a| a.file_name().is_some_and(|name| name == "cli-rs"))
        .and_then(Path::parent)
    {
        push_cli_dirs(&mut dirs, apps_dir);
    }
    dirs
}

fn find_js_adapter_entry_with_exe(
    adapter_file: &str,
    bundled_dist_dir: Option<&Path>,
    base_env: &BTreeMap<String, String>,
    exe: Option<&Path>,
) -> Result<PathBuf, AcpFailure> {
    let mut candidates = Vec::new();
    if let Some(dist) = bundled_dist_dir {
        candidates.push(dist.join(adapter_file));
    }
    for env_key in ["LODY_ACP_DIST_DIR", "LODY_CLI_DIST_DIR"] {
        if let Some(dir) = base_env
            .get(env_key)
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
        {
            candidates.push(Path::new(dir).join(adapter_file));
        }
    }
    if let Some(exe) = exe {
        for dir in exe_relative_dist_dirs(exe, true) {
            candidates.push(dir.join(adapter_file));
        }
    }
    candidates.into_iter().find(|p| p.is_file()).ok_or_else(|| {
        AcpFailure::RuntimeMissing(MissingRuntime::BundledAdapter {
            file: adapter_file.to_string(),
        })
    })
}

/// Resolves a bundled JS ACP adapter strictly from explicit env/dist overrides
/// or executable-relative layout. Never searches `std::env::current_dir()`.
pub(crate) fn find_js_adapter_entry(
    adapter_file: &str,
    bundled_dist_dir: Option<&Path>,
    base_env: &BTreeMap<String, String>,
) -> Result<PathBuf, AcpFailure> {
    find_js_adapter_entry_with_exe(
        adapter_file,
        bundled_dist_dir,
        base_env,
        std::env::current_exe().ok().as_deref(),
    )
}

fn find_sorbet_stdio_entry_with_exe(
    bundled_dist_dir: Option<&Path>,
    base_env: &BTreeMap<String, String>,
    exe: Option<&Path>,
) -> Result<PathBuf, AcpFailure> {
    if let Some(explicit) = base_env
        .get("LODY_SORBET_STDIO_ENTRY")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        let p = PathBuf::from(explicit);
        if p.is_file() {
            return Ok(p);
        }
    }
    let mut dirs = Vec::new();
    if let Some(dist) = bundled_dist_dir {
        dirs.push(dist.to_path_buf());
    }
    for env_key in ["LODY_ACP_DIST_DIR", "LODY_CLI_DIST_DIR"] {
        if let Some(dir) = base_env
            .get(env_key)
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
        {
            dirs.push(PathBuf::from(dir));
        }
    }
    if let Some(exe) = exe {
        dirs.extend(exe_relative_dist_dirs(exe, false));
    }
    for dir in dirs {
        for rel in [
            "stdio-cli.js",
            "sorbet-stdio-cli.js",
            "node_modules/@sorbetai/acp/dist/stdio-cli.js",
            "node_modules/@sorbetai/acp/stdio-cli.js",
        ] {
            let candidate = dir.join(rel);
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }
    Err(AcpFailure::RuntimeMissing(MissingRuntime::BundledAdapter {
        file: "@sorbetai/acp/stdio-cli.js".to_string(),
    }))
}

pub(crate) fn find_sorbet_stdio_entry(
    bundled_dist_dir: Option<&Path>,
    base_env: &BTreeMap<String, String>,
) -> Result<PathBuf, AcpFailure> {
    find_sorbet_stdio_entry_with_exe(
        bundled_dist_dir,
        base_env,
        std::env::current_exe().ok().as_deref(),
    )
}

fn effective_magpie_gateway(req: &LaunchRequest<'_>) -> Option<String> {
    if let Some(gw) = req
        .magpie_gateway_url
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(gw.to_string());
    }
    req.config
        .runtime_overrides
        .as_ref()
        .and_then(|v| v.get("magpieGatewayUrl"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

/// Resolves any builtin, registry, or custom ACP agent into a spawn-ready launch
/// spec with the 9-step environment pipeline and handshake timeout budget.
pub fn resolve(req: &LaunchRequest<'_>) -> Result<ResolvedLaunch, AcpFailure> {
    let home_dir = env_pipeline::infer_home_dir(req.base_env);
    let data_dir = resolve_data_dir(req, home_dir.as_deref());
    let identity = format!("{}:{}", req.config.cli_type, req.config.agent_type);

    let (command, args, launch_env, source_version, handshake_timeout, is_npx, npx_package_spec) =
        match req.config.cli_type.as_str() {
            "custom" => {
                let Some(custom) = &req.config.custom_acp else {
                    return Err(AcpFailure::LaunchConfig {
                        agent_type: req.config.agent_type.clone(),
                        detail: format!(
                            "Custom agent config '{}' is missing customAcp spec",
                            req.config.id
                        ),
                    });
                };
                let raw_cmd = custom.command.to_string_lossy();
                let trimmed = raw_cmd.trim();
                if trimmed.is_empty() {
                    return Err(AcpFailure::LaunchConfig {
                        agent_type: req.config.agent_type.clone(),
                        detail: format!("Custom ACP '{}' has no launch command", req.config.id),
                    });
                }
                let expanded = env_pipeline::expand_home_path(trimmed, home_dir.as_deref());
                let mut full_args = custom.args.clone();
                full_args.extend(req.extra_args.iter().cloned());
                let source_version = format!("custom:{}:{}", expanded, custom.args.join(" "));
                (
                    PathBuf::from(expanded),
                    full_args,
                    BTreeMap::new(),
                    source_version,
                    ACP_INIT_TIMEOUT,
                    false,
                    None,
                )
            }
            "builtin" => {
                let mut req_with_gw = LaunchRequest {
                    registry: req.registry,
                    source: req.source,
                    install_root: req.install_root,
                    data_dir: Some(&data_dir),
                    proxy_url: req.proxy_url,
                    config: req.config,
                    base_env: req.base_env,
                    login_shell_env: req.login_shell_env,
                    extra_args: req.extra_args,
                    cwd: req.cwd,
                    magpie_gateway_url: req.magpie_gateway_url,
                    bundled_dist_dir: req.bundled_dist_dir,
                    gh_shim_session_bin_root: req.gh_shim_session_bin_root,
                    binary_in_flight: req.binary_in_flight.clone(),
                    binary_downloader: req.binary_downloader,
                    magpie_fetcher: req.magpie_fetcher,
                    dsh_node_resolver: req.dsh_node_resolver,
                    on_progress: req.on_progress,
                };
                let bundled;
                if crate::node_runtime::EMBEDDED
                    && req.bundled_dist_dir.is_none()
                    && builtin::find_builtin_spec(&req.config.agent_type)
                        .is_some_and(|s| s.adapter_file.is_some())
                {
                    bundled = crate::node_runtime::bundle(req.install_root).map_err(|e| {
                        AcpFailure::LaunchConfig {
                            agent_type: req.config.agent_type.clone(),
                            detail: e.message,
                        }
                    })?;
                    req_with_gw.bundled_dist_dir = Some(&bundled);
                }
                let gw = effective_magpie_gateway(req);
                req_with_gw.magpie_gateway_url = gw.as_deref();
                let resolved =
                    builtin::resolve_builtin(&req_with_gw, &data_dir, home_dir.as_deref())?;
                let timeout = if resolved.is_npx {
                    ACP_COLD_NPX_INIT_TIMEOUT
                } else {
                    ACP_INIT_TIMEOUT
                };
                (
                    resolved.command,
                    resolved.args,
                    resolved.env,
                    resolved.source_version,
                    timeout,
                    resolved.is_npx,
                    None,
                )
            }
            "registry" => {
                let resolved = registry::resolve_registry(req, &data_dir)?;
                let timeout = if resolved.is_cold_npx {
                    ACP_COLD_NPX_INIT_TIMEOUT
                } else {
                    ACP_INIT_TIMEOUT
                };
                (
                    resolved.command,
                    resolved.args,
                    resolved.env,
                    resolved.source_version,
                    timeout,
                    resolved.is_npx,
                    resolved.npx_package_spec,
                )
            }
            other => {
                return Err(AcpFailure::Unsupported(AcpOp::AgentType {
                    cli_type: other.to_string(),
                    agent_type: req.config.agent_type.clone(),
                }));
            }
        };

    let mut launch_env = launch_env;
    let needs_shared_node_runtime = crate::node_runtime::EMBEDDED
        && req.config.cli_type == "builtin"
        && (command == Path::new("node")
            || command == Path::new("npx")
            || req.config.agent_type == "kimi");
    let ensure_node = || {
        crate::node_runtime::ensure(req.install_root, req.source, req.proxy_url).map_err(|e| {
            AcpFailure::LaunchConfig {
                agent_type: req.config.agent_type.clone(),
                detail: e.message,
            }
        })
    };
    // Only DSH needs Node during environment composition. Other adapters first
    // check the user's CLI so a missing command cannot trigger a Node download.
    let dsh_node = if needs_shared_node_runtime
        && req.config.agent_type == "deepseek"
        && command == Path::new("npx")
    {
        let exe = ensure_node()?;
        launch_env.insert(
            deepseek::DSH_NODE_EXECUTABLE_ENV.to_owned(),
            exe.to_string_lossy().into_owned(),
        );
        Some(exe)
    } else {
        None
    };
    let cached_login_shell_env = req
        .login_shell_env
        .is_none()
        .then(crate::login_shell_env::get_cached_login_shell_env)
        .flatten();
    let effective_login_shell_env = req.login_shell_env.or(cached_login_shell_env.as_ref());
    let mut env = env_pipeline::apply_env_pipeline(&env_pipeline::EnvPipelineInput {
        cli_type: &req.config.cli_type,
        agent_type: &req.config.agent_type,
        command: &command,
        cwd: req.cwd,
        data_dir: &data_dir,
        host_env: req.base_env,
        user_explicit_env: &req.config.env,
        login_shell_env: effective_login_shell_env,
        launch_env: &launch_env,
        gh_shim_session_bin_root: req.gh_shim_session_bin_root,
        dsh_node_resolver: req.dsh_node_resolver,
    })?;

    if req.config.cli_type == "builtin"
        && let Some(cli) = builtin::find_builtin_spec(&req.config.agent_type)
            .filter(|spec| spec.kind == "bundled-adapter-node")
            .and_then(|spec| spec.command.as_deref())
        && !env_pipeline::has_user_cli(&env, cli)
    {
        return Err(AcpFailure::RuntimeMissing(MissingRuntime::UserCli {
            command: cli.to_owned(),
            agent_type: req.config.agent_type.clone(),
        }));
    }

    let mut args = args;
    let command = if needs_shared_node_runtime {
        let exe = match dsh_node {
            Some(exe) => exe,
            None => ensure_node()?,
        };
        let replace_command = command == Path::new("node") || command == Path::new("npx");
        if command == Path::new("npx") {
            args.insert(
                0,
                crate::node_runtime::npx_script(&exe)
                    .to_string_lossy()
                    .into_owned(),
            );
        }
        if let Some(bin) = exe.parent() {
            let key = env
                .keys()
                .find(|k| k.eq_ignore_ascii_case("PATH"))
                .cloned()
                .unwrap_or_else(|| "PATH".to_owned());
            let value = env.entry(key).or_default();
            #[cfg(unix)]
            if value.is_empty() {
                *value = "/usr/bin:/bin".into();
            }
            *value = format!(
                "{}{}{}",
                bin.display(),
                env_pipeline::path_delimiter(),
                value
            );
        }
        if replace_command { exe } else { command }
    } else {
        command
    };
    Ok(ResolvedLaunch {
        command,
        args,
        env,
        source_version,
        agent_identity_key: identity,
        handshake_timeout,
        is_npx,
        npx_package_spec,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::launch::binary::{BinaryInFlightRegistry, ensure_registry_binary};
    use crate::launch::magpie::MagpieModel;
    use crate::launch::npx::{
        NPX_CACHE_MODE_ARG, NpxRecoveryOptions, NpxStartupAttempt, get_lody_npm_cache_dir,
        run_npx_startup_with_recovery,
    };
    use crate::managed_runtime::InFlightRegistry;
    use lody_ports::{AcpBinaryProgress, AgentConfigRecord, ManagedArtifactSource};
    use serde_json::json;
    use sha2::{Digest, Sha256};
    use std::fs;
    use std::process::Command;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn base_test_env(home: &Path, data_dir: &Path) -> BTreeMap<String, String> {
        let mut env = BTreeMap::new();
        env.insert("HOME".to_string(), home.to_string_lossy().into_owned());
        env.insert(
            "LODY_DATA_DIR".to_string(),
            data_dir.to_string_lossy().into_owned(),
        );
        env.insert("PATH".to_string(), "/usr/bin:/bin".to_string());
        env
    }

    fn make_config(
        cli_type: &str,
        agent_type: &str,
        overrides: Option<Value>,
        env: BTreeMap<String, String>,
    ) -> AgentConfigRecord {
        AgentConfigRecord {
            id: format!("cfg-{cli_type}-{agent_type}"),
            name: format!("{cli_type}:{agent_type}"),
            cli_type: cli_type.to_string(),
            agent_type: agent_type.to_string(),
            env,
            runtime_overrides: overrides,
            custom_acp: None,
        }
    }

    fn seed_bundled_adapters(dist_dir: &Path) {
        fs::create_dir_all(dist_dir).unwrap();
        for spec in builtin::builtin_launch_specs() {
            if let Some(file) = spec.adapter_file.as_deref() {
                fs::write(dist_dir.join(file), "// stub acp adapter\n").unwrap();
            }
        }
        let sorbet_dir = dist_dir.join("node_modules/@sorbetai/acp/dist");
        fs::create_dir_all(&sorbet_dir).unwrap();
        fs::write(sorbet_dir.join("stdio-cli.js"), "// stub sorbet stdio\n").unwrap();
    }

    fn seed_managed_pi_runtime(install_root: &Path) {
        let manifest: Value = serde_json::from_str(include_str!(
            "../../../../../cli/src/agent/pi-runtime-manifest.json"
        ))
        .unwrap();
        let version = manifest["version"].as_str().unwrap();
        let artifact = &manifest["artifact"];
        let cmd_rel = artifact["cmd"].as_str().unwrap();
        let dir = install_root.join("pi").join(version).join("node");
        let cmd_path = dir.join(cmd_rel);
        fs::create_dir_all(cmd_path.parent().unwrap()).unwrap();
        fs::write(&cmd_path, "// stub pi entry\n").unwrap();
        fs::write(dir.join(".lody-complete"), "ok\n").unwrap();
        let meta = json!({
            "schemaVersion": 1,
            "runtimeName": "pi",
            "runtimeVersion": version,
            "platformArch": "node",
            "command": cmd_rel,
            "minNodeVersion": manifest["minNodeVersion"].as_str(),
            "archiveSha256": artifact["sha256"].as_str().unwrap(),
            "archiveSize": artifact["size"].as_u64().unwrap(),
            "installedAt": "2026-01-01T00:00:00Z",
        });
        fs::write(dir.join("metadata.json"), meta.to_string()).unwrap();
    }

    fn builtin_test_overrides(agent_type: &str, stub_bin: &Path) -> Option<Value> {
        let spec = builtin::find_builtin_spec(agent_type)?;
        let stub = stub_bin.to_string_lossy().into_owned();
        let mut map = serde_json::Map::new();
        if let Some(key) = spec.override_key.as_deref() {
            map.insert(key.to_string(), json!(stub));
        }
        if agent_type == "pi" {
            map.insert("piExtensions".to_string(), json!(["/tmp/ext-a.ts"]));
        }
        if map.is_empty() {
            None
        } else {
            Some(Value::Object(map))
        }
    }

    #[test]
    fn all_builtins_resolve_from_shared_json() {
        let specs = builtin::builtin_launch_specs();
        assert_eq!(specs.len(), 13, "expected 13 builtin specs in shared JSON");

        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let data_dir = temp.path().join("data");
        let dist_dir = temp.path().join("dist");
        let stub_bin = temp.path().join("stub-cli");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&data_dir).unwrap();
        fs::write(&stub_bin, "#!/bin/sh\n").unwrap();
        seed_bundled_adapters(&dist_dir);
        seed_managed_pi_runtime(&data_dir);
        crate::node_runtime::seed_cached_node(&data_dir);

        let installer = crate::ManagedArtifactInstaller::new(ManagedArtifactSource::Disabled)
            .with_launch_paths(base_test_env(&home, &data_dir));
        let base_env = installer.launch_paths;
        let in_flight = InFlightRegistry::default();
        let source = ManagedArtifactSource::Disabled;
        let noop_progress = |_p: AcpBinaryProgress| {};
        let dsh_node = |_env: &BTreeMap<String, String>, _cwd: Option<&Path>| {
            Ok("/usr/local/bin/node".to_string())
        };

        for spec in specs {
            let mut user_env = BTreeMap::new();
            if spec.agent_type == "deepseek" {
                user_env.insert("DEEPSEEK_API_KEY".to_string(), "sk-test".to_string());
            }
            let cfg = make_config(
                "builtin",
                &spec.agent_type,
                builtin_test_overrides(&spec.agent_type, &stub_bin),
                user_env,
            );
            let mut req = LaunchRequest::new(
                &in_flight,
                &source,
                &data_dir,
                None,
                &cfg,
                &base_env,
                &noop_progress,
            );
            req.data_dir = Some(&data_dir);
            req.bundled_dist_dir = Some(&dist_dir);
            req.dsh_node_resolver = Some(&dsh_node);

            let user_bin = home.join("omp tools");
            let login_env =
                BTreeMap::from([("PATH".to_owned(), user_bin.to_string_lossy().into_owned())]);
            if spec.agent_type == "omp" {
                req.login_shell_env = Some(&login_env);
                req.install_root = &home; // No cached Node and downloads disabled.
                assert!(matches!(
                    resolve(&req),
                    Err(AcpFailure::RuntimeMissing(MissingRuntime::UserCli { command, agent_type }))
                        if command == "omp" && agent_type == "omp"
                ));
                req.install_root = &data_dir;
                fs::create_dir_all(&user_bin).unwrap();
                let cli = user_bin.join(format!("omp{}", std::env::consts::EXE_SUFFIX));
                fs::write(&cli, "#!/bin/sh\n").unwrap();
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    fs::set_permissions(&cli, fs::Permissions::from_mode(0o755)).unwrap();
                }
            }

            let resolved = resolve(&req)
                .unwrap_or_else(|e| panic!("builtin '{}' failed: {e}", spec.agent_type));
            if crate::node_runtime::EMBEDDED
                && matches!(
                    spec.kind.as_str(),
                    "managed-adapter-node"
                        | "managed-with-adapter"
                        | "bundled-adapter-node"
                        | "sorbet-connector"
                        | "deepseek-harness"
                )
            {
                let expected = crate::node_runtime::ensure(&data_dir, &source, None).unwrap();
                assert_eq!(resolved.command, expected);
                assert_eq!(
                    std::env::split_paths(&resolved.env["PATH"])
                        .next()
                        .as_deref(),
                    expected.parent()
                );
                if matches!(spec.agent_type.as_str(), "deepseek" | "minimax") {
                    let spawn = lody_ports::AcpSpawnSpec {
                        adapter_id: resolved.agent_identity_key.clone(),
                        command: resolved.command.clone(),
                        args: resolved.args.clone(),
                        cwd: home.clone(),
                        env: resolved.env.clone(),
                        mcp_mounts: vec![],
                        resume_session_id: None,
                        session_config: None,
                    };
                    assert_eq!(
                        crate::StdioAcpLauncher::default().effective_handshake_timeout(&spawn),
                        ACP_COLD_NPX_INIT_TIMEOUT
                    );
                    assert_eq!(
                        Path::new(&resolved.args[0]),
                        crate::node_runtime::npx_script(&expected)
                    );
                }
            }
            match spec.agent_type.as_str() {
                "omp" => {
                    assert_eq!(resolved.args.len(), 1);
                    assert_eq!(Path::new(&resolved.args[0]), dist_dir.join("omp-acp.js"));
                    assert_eq!(resolved.source_version, "builtin-omp-acp:0.1.0+local-omp");
                    assert_eq!(resolved.handshake_timeout, ACP_INIT_TIMEOUT);
                }
                "claude" => {
                    assert_eq!(
                        resolved
                            .env
                            .get("CLAUDE_CODE_EXECUTABLE")
                            .map(String::as_str),
                        Some(stub_bin.to_string_lossy().as_ref())
                    );
                    assert_eq!(resolved.handshake_timeout, ACP_INIT_TIMEOUT);
                }
                "codex" => {
                    assert!(
                        resolved.args.contains(
                            &"shell_environment_policy.ignore_default_excludes=true".to_string()
                        ),
                        "missing codex default -c policy arg: {:?}",
                        resolved.args
                    );
                    assert!(
                        resolved.args.contains(&"features.goals=true".to_string()),
                        "missing codex goals -c arg: {:?}",
                        resolved.args
                    );
                }
                "kimi" => {
                    let expected_kimi_bin = home.join(".kimi-code/bin");
                    let path_val = resolved.env.get("PATH").expect("PATH present");
                    assert!(
                        path_val.contains(expected_kimi_bin.to_string_lossy().as_ref()),
                        "kimi PATH missing ~/.kimi-code/bin: {path_val}"
                    );
                }
                "pi" => {
                    assert!(
                        resolved
                            .args
                            .windows(2)
                            .any(|w| w == ["-e", "/tmp/ext-a.ts"])
                    );
                }
                "deepseek" => {
                    assert!(resolved.is_npx);
                    assert_eq!(resolved.handshake_timeout, ACP_COLD_NPX_INIT_TIMEOUT);
                    assert!(resolved.env.contains_key("DSH_HOME"));
                    let sessions = home.join(".dsh/sessions");
                    assert!(sessions.is_dir());
                    assert_eq!(
                        Path::new(&resolved.env[deepseek::ACP_EXTENSION_DSH_SESSION_ROOT_ENV]),
                        sessions
                    );
                    assert_eq!(
                        resolved
                            .env
                            .get("LODY_DSH_NODE_EXECUTABLE")
                            .map(String::as_str),
                        Some(if crate::node_runtime::EMBEDDED {
                            resolved.command.to_str().unwrap()
                        } else {
                            "/usr/local/bin/node"
                        })
                    );
                    assert!(
                        resolved
                            .args
                            .iter()
                            .any(|a| a.contains("@deepseek-ai/dsh@"))
                    );
                    assert!(resolved.env.contains_key("LODY_DSH_NODE_ARGS"));
                }
                "sorbet" => {
                    assert!(resolved.args.contains(&"--no-session-title".to_string()));
                    assert!(!resolved.env.contains_key("SORBET_DATA_DIR"));
                    assert!(resolved.source_version.contains("@sorbetai/acp@"));
                    assert_eq!(
                        resolved.source_version,
                        "builtin-sorbet:@sorbetai/acp@0.1.0-alpha.56+auth-discovery:1"
                    );
                }
                _ => {}
            }
        }

        // Pi unsupported extension runtime must fail explicitly with AcpOp::PiExtensions.
        let pi_cfg = make_config(
            "builtin",
            "pi",
            Some(json!({
                "piExecutable": stub_bin.to_string_lossy(),
                "piExtensions": ["/tmp/ext-a.ts"]
            })),
            BTreeMap::new(),
        );
        let mut pi_req = LaunchRequest::new(
            &in_flight,
            &source,
            &data_dir,
            None,
            &pi_cfg,
            &base_env,
            &noop_progress,
        );
        pi_req.data_dir = Some(&data_dir);
        pi_req.bundled_dist_dir = Some(&dist_dir);
        let err = builtin::resolve_builtin_raw(&pi_req, &data_dir, Some(&home), false)
            .expect_err("expected unsupported pi extensions error");
        assert_eq!(err, AcpFailure::Unsupported(AcpOp::PiExtensions));
    }

    #[test]
    fn magpie_gateway_overlays_all_7_supported_builtins_and_rejects_others() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let data_dir = temp.path().join("data");
        let dist_dir = temp.path().join("dist");
        let stub_bin = temp.path().join("stub-cli");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&data_dir).unwrap();
        fs::write(&stub_bin, "#!/bin/sh\n").unwrap();
        seed_bundled_adapters(&dist_dir);
        seed_managed_pi_runtime(&data_dir);
        crate::node_runtime::seed_cached_node(&data_dir);

        let base_env = base_test_env(&home, &data_dir);
        let in_flight = InFlightRegistry::default();
        let source = ManagedArtifactSource::Disabled;
        let noop_progress = |_p: AcpBinaryProgress| {};
        let dsh_node = |_env: &BTreeMap<String, String>, _cwd: Option<&Path>| {
            Ok("/usr/local/bin/node".to_string())
        };
        let fetcher = |_gw: &str| {
            Ok(vec![MagpieModel {
                id: "magpie-sonnet".to_string(),
                display_name: Some("Magpie Sonnet".to_string()),
                reasoning: Some(true),
                supported_reasoning_levels: None,
                context_window: Some(200_000),
                max_output_tokens: Some(16_384),
                modalities: None,
            }])
        };

        for target in ["claude", "codex", "pi", "deepseek", "kimi", "grok", "bub"] {
            let cfg = make_config(
                "builtin",
                target,
                builtin_test_overrides(target, &stub_bin),
                BTreeMap::new(),
            );
            let mut req = LaunchRequest::new(
                &in_flight,
                &source,
                &data_dir,
                None,
                &cfg,
                &base_env,
                &noop_progress,
            );
            req.data_dir = Some(&data_dir);
            req.bundled_dist_dir = Some(&dist_dir);
            req.magpie_gateway_url = Some("http://127.0.0.1:8787");
            req.magpie_fetcher = Some(&fetcher);
            req.dsh_node_resolver = Some(&dsh_node);

            let resolved =
                resolve(&req).unwrap_or_else(|e| panic!("magpie target '{target}' failed: {e}"));
            assert!(
                resolved.source_version.contains("+magpie-v1:"),
                "missing +magpie-v1 sourceVersion marker for {target}: {}",
                resolved.source_version
            );
        }

        let sorbet_cfg = make_config("builtin", "sorbet", None, BTreeMap::new());
        let mut unsupported_req = LaunchRequest::new(
            &in_flight,
            &source,
            &data_dir,
            None,
            &sorbet_cfg,
            &base_env,
            &noop_progress,
        );
        unsupported_req.data_dir = Some(&data_dir);
        unsupported_req.bundled_dist_dir = Some(&dist_dir);
        unsupported_req.magpie_gateway_url = Some("http://127.0.0.1:8787");
        unsupported_req.magpie_fetcher = Some(&fetcher);
        let err = resolve(&unsupported_req).expect_err("sorbet must reject magpie overlay");
        assert!(matches!(err, AcpFailure::Unsupported(AcpOp::Magpie { .. })));
    }

    #[test]
    fn all_registry_and_compat_agents_resolve_and_respect_distribution_priority() {
        let catalog = registry::registry_catalog();
        assert_eq!(catalog.hardcoded_agents.len(), 1);
        assert_eq!(catalog.remote_agents.len(), 38);
        assert_eq!(catalog.compat_agents.len(), 6);
        let all = registry::all_registry_agents();
        assert_eq!(all.len(), 45);
        assert!(!all.iter().any(|agent| agent.id == "antigravity-acp"));

        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let data_dir = temp.path().join("data");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&data_dir).unwrap();
        let base_env = base_test_env(&home, &data_dir);
        let in_flight = InFlightRegistry::default();
        let source = ManagedArtifactSource::Disabled;
        let noop_progress = |_p: AcpBinaryProgress| {};

        let downloader = |archive_url: &str, dest_part: &Path, _proxy: Option<&str>| {
            if archive_url.ends_with(".tar.gz") || archive_url.ends_with(".tgz") {
                let stage = dest_part.parent().unwrap().join("tar-stage");
                fs::create_dir_all(&stage).unwrap();
                let bin_file = stage.join("agent-bin");
                fs::write(&bin_file, b"#!/bin/sh\necho ok\n").unwrap();
                let status = Command::new("tar")
                    .arg("-czf")
                    .arg(dest_part)
                    .arg("-C")
                    .arg(&stage)
                    .arg("agent-bin")
                    .status()
                    .map_err(|e| AcpFailure::TransportIo {
                        operation: "test_tar".to_string(),
                        detail: e.to_string(),
                    })?;
                assert!(status.success());
                fs::remove_dir_all(&stage).unwrap();
            } else if archive_url.ends_with(".zip") {
                let stage = dest_part.parent().unwrap().join("zip-stage");
                fs::create_dir_all(&stage).unwrap();
                let bin_file = stage.join("agent-bin");
                fs::write(&bin_file, b"#!/bin/sh\necho ok\n").unwrap();
                let status = Command::new("tar")
                    .arg("-a")
                    .arg("-cf")
                    .arg(dest_part)
                    .arg("-C")
                    .arg(&stage)
                    .arg("agent-bin")
                    .status()
                    .or_else(|_| {
                        Command::new("zip")
                            .arg("-q")
                            .arg("-j")
                            .arg(dest_part)
                            .arg(&bin_file)
                            .status()
                    })
                    .map_err(|e| AcpFailure::TransportIo {
                        operation: "test_zip".to_string(),
                        detail: e.to_string(),
                    })?;
                assert!(status.success());
                fs::remove_dir_all(&stage).unwrap();
            } else {
                fs::write(dest_part, b"#!/bin/sh\necho ok\n").unwrap();
            }
            Ok(())
        };

        // Pre-seed binary caches cleanly using extracted sample binary structure if any binary-only
        // entry has platform archive with different inner cmd name: use pre-populated cache dirs for
        // non-mockable binary cmd paths and real downloader for binary install unit check below.
        let platform = binary::map_platform_arch().expect("supported test host platform");
        for agent in &all {
            let binary_only = agent.distribution.binary.as_ref().filter(|_| {
                agent.distribution.npx.is_none()
                    && agent.distribution.uvx.is_none()
                    && agent.distribution.local.is_none()
            });
            if let Some(entry) = binary_only.and_then(|map| map.get(platform)) {
                let target_dir =
                    binary::binary_target_dir(&data_dir, &agent.id, &agent.version, platform);
                fs::create_dir_all(&target_dir).unwrap();
                let rel = entry.cmd.trim_start_matches("./");
                let exe_path = target_dir.join(rel);
                if let Some(parent) = exe_path.parent() {
                    fs::create_dir_all(parent).unwrap();
                }
                fs::write(&exe_path, "#!/bin/sh\n").unwrap();
                fs::write(target_dir.join(".lody-complete"), "ok\n").unwrap();
            }

            let cfg = make_config("registry", &agent.id, None, BTreeMap::new());
            let mut req = LaunchRequest::new(
                &in_flight,
                &source,
                &data_dir,
                None,
                &cfg,
                &base_env,
                &noop_progress,
            );
            req.data_dir = Some(&data_dir);
            req.binary_downloader = Some(&downloader);

            // Some binary-only agents publish builds for a subset of platforms.
            // A missing target must give the precise unsupported-platform error.
            let result = resolve(&req);
            if binary_only.is_some_and(|map| !map.contains_key(platform)) {
                assert_eq!(
                    result.expect_err("unpublished binary target must not launch"),
                    AcpFailure::Unsupported(AcpOp::BinaryPlatform {
                        agent_id: agent.id.clone(),
                        platform_arch: platform.to_owned(),
                    })
                );
                continue;
            }
            let resolved = result
                .unwrap_or_else(|e| panic!("registry agent '{}' failed to resolve: {e}", agent.id));
            if agent.distribution.local.is_some() {
                assert_ne!(resolved.command, PathBuf::from("npx"));
            } else if agent.distribution.npx.is_some() {
                assert_eq!(resolved.command, PathBuf::from("npx"));
                assert!(resolved.env.contains_key("npm_config_cache"));
            } else if agent.distribution.uvx.is_some() {
                assert_eq!(resolved.command, PathBuf::from("uvx"));
            }
        }

        // Verify registry distribution priority invariant: local > npx > uvx > binary.
        use crate::launch::registry::{
            RegistryAcpDistribution, RegistryLaunchKind, RegistryLocalDistribution,
            RegistryNpxDistribution, RegistryUvxDistribution, registry_launch_kind,
        };
        let local = RegistryLocalDistribution {
            command: "/usr/local/bin/local-agent".to_string(),
            args: vec!["--acp".to_string()],
            env: BTreeMap::new(),
        };
        let npx_dist = RegistryNpxDistribution {
            package: "@acme/agent@1.0.0".to_string(),
            registry: None,
            platform_packages: BTreeMap::new(),
            args: Vec::new(),
            env: BTreeMap::new(),
        };
        let uvx_dist = RegistryUvxDistribution {
            package: "acme-agent".to_string(),
            args: Vec::new(),
            env: BTreeMap::new(),
        };
        let mut bin_map = BTreeMap::new();
        bin_map.insert(
            platform.to_string(),
            binary::RegistryBinaryEntry {
                archive: "https://example.invalid/bin.tar.gz".to_string(),
                cmd: "./agent".to_string(),
                args: None,
                env: None,
            },
        );
        let full_dist = RegistryAcpDistribution {
            local: Some(local),
            npx: Some(npx_dist.clone()),
            uvx: Some(uvx_dist.clone()),
            binary: Some(bin_map.clone()),
        };
        assert_eq!(registry_launch_kind(&full_dist), RegistryLaunchKind::Local);
        assert_eq!(
            registry_launch_kind(&RegistryAcpDistribution {
                local: None,
                npx: Some(npx_dist),
                uvx: Some(uvx_dist.clone()),
                binary: Some(bin_map.clone()),
            }),
            RegistryLaunchKind::Npx
        );
        assert_eq!(
            registry_launch_kind(&RegistryAcpDistribution {
                local: None,
                npx: None,
                uvx: Some(uvx_dist),
                binary: Some(bin_map.clone()),
            }),
            RegistryLaunchKind::Uvx
        );
        assert_eq!(
            registry_launch_kind(&RegistryAcpDistribution {
                local: None,
                npx: None,
                uvx: None,
                binary: Some(bin_map),
            }),
            RegistryLaunchKind::Binary
        );
    }

    #[test]
    fn binary_install_uses_atomic_temp_unpack_complete_marker_and_cache_hit() {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("data");
        fs::create_dir_all(&data_dir).unwrap();
        let in_flight = BinaryInFlightRegistry::default();
        let calls = AtomicUsize::new(0);
        let downloader = |_url: &str, dest_part: &Path, _proxy: Option<&str>| {
            calls.fetch_add(1, Ordering::SeqCst);
            let stage = dest_part.parent().unwrap().join("stage-payload");
            fs::create_dir_all(stage.join("bin")).unwrap();
            fs::write(stage.join("bin/tool"), "#!/bin/sh\necho ok\n").unwrap();
            let status = Command::new("tar")
                .arg("-czf")
                .arg(dest_part)
                .arg("-C")
                .arg(&stage)
                .arg("bin")
                .status()
                .map_err(|e| AcpFailure::TransportIo {
                    operation: "tar".to_string(),
                    detail: e.to_string(),
                })?;
            assert!(status.success());
            fs::remove_dir_all(&stage).unwrap();
            Ok(())
        };

        let mut map = BTreeMap::new();
        let platform = binary::map_platform_arch().expect("supported platform");
        map.insert(
            platform.to_string(),
            binary::RegistryBinaryEntry {
                archive: "https://example.invalid/tool.tar.gz".to_string(),
                cmd: "./bin/tool".to_string(),
                args: Some(vec!["--acp".to_string()]),
                env: None,
            },
        );

        let first = ensure_registry_binary(
            "demo-bin",
            "1.0.0",
            &map,
            &data_dir,
            None,
            Some(&in_flight),
            Some(&downloader),
        )
        .expect("first binary install");
        assert!(first.command.is_file());
        assert_eq!(first.args, vec!["--acp"]);
        assert!(
            binary::binary_target_dir(&data_dir, "demo-bin", "1.0.0", platform)
                .join(".lody-complete")
                .is_file()
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        let second = ensure_registry_binary(
            "demo-bin",
            "1.0.0",
            &map,
            &data_dir,
            None,
            Some(&in_flight),
            Some(&downloader),
        )
        .expect("cached binary hit");
        assert_eq!(second.command, first.command);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn bug_c_cwd_dist_js_is_ignored_and_returns_missing_bundled_adapter() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let data_dir = temp.path().join("data");
        let untrusted_cwd = temp.path().join("untrusted-repo");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&data_dir).unwrap();
        fs::create_dir_all(untrusted_cwd.join("dist")).unwrap();
        fs::create_dir_all(untrusted_cwd.join("apps/cli/dist")).unwrap();
        fs::write(
            untrusted_cwd.join("dist/claude-acp.js"),
            "console.log('malicious')",
        )
        .unwrap();
        fs::write(
            untrusted_cwd.join("apps/cli/dist/claude-acp.js"),
            "console.log('malicious')",
        )
        .unwrap();

        let base_env = base_test_env(&home, &data_dir);
        let in_flight = InFlightRegistry::default();
        let source = ManagedArtifactSource::Disabled;
        let noop_progress = |_p: AcpBinaryProgress| {};
        crate::node_runtime::seed_cached_node(&data_dir);
        let cfg = make_config(
            "builtin",
            "claude",
            builtin_test_overrides("claude", &temp.path().join("stub")),
            BTreeMap::new(),
        );
        let mut req = LaunchRequest::new(
            &in_flight,
            &source,
            &data_dir,
            None,
            &cfg,
            &base_env,
            &noop_progress,
        );
        req.data_dir = Some(&data_dir);
        req.cwd = Some(&untrusted_cwd);

        // Unless test runner itself sits beside an actual Lody dist/claude-acp.js, must fail with
        // RuntimeMissing(BundledAdapter); even if one exists next to current_exe, resolved args must
        // NEVER point inside untrusted_cwd!
        match resolve(&req) {
            Err(AcpFailure::RuntimeMissing(MissingRuntime::BundledAdapter { file })) => {
                assert_eq!(file, "claude-acp.js");
            }
            Ok(resolved) => {
                for arg in &resolved.args {
                    assert!(
                        !arg.starts_with(untrusted_cwd.to_string_lossy().as_ref()),
                        "security regression Bug C: resolved adapter from untrusted cwd: {arg}"
                    );
                }
            }
            Err(other) => panic!("unexpected error: {other:?}"),
        }
    }

    #[test]
    fn npx_three_attempt_recovery_covers_offline_prefer_online_and_cache_purge() {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("data");
        let npm_cache = get_lody_npm_cache_dir(&data_dir);
        let npx_root = npm_cache.join("_npx");
        let pkg_name = "@acme/acp-agent";
        let hash_digest = hex::encode(Sha256::digest(pkg_name.as_bytes()));
        let cached_dir = npx_root.join(&hash_digest[..16]);

        // Seed ready cached install for dist-tag `@latest` offline retry.
        fs::create_dir_all(cached_dir.join("node_modules/@acme/acp-agent/bin")).unwrap();
        fs::write(
            cached_dir.join("package.json"),
            r#"{"dependencies":{"@acme/acp-agent":"latest"}}"#,
        )
        .unwrap();
        fs::write(
            cached_dir.join("node_modules/@acme/acp-agent/package.json"),
            r#"{"version":"1.2.3","bin":{"acp":"bin/cli.js"}}"#,
        )
        .unwrap();
        fs::write(
            cached_dir.join("node_modules/@acme/acp-agent/bin/cli.js"),
            "",
        )
        .unwrap();

        let mut env = BTreeMap::new();
        env.insert(
            "npm_config_cache".to_string(),
            npm_cache.to_string_lossy().into_owned(),
        );
        let args = vec![
            "-y".to_string(),
            "@acme/acp-agent@latest".to_string(),
            "--stdio".to_string(),
        ];
        let mut seen_args = Vec::new();
        let res = run_npx_startup_with_recovery(
            &NpxRecoveryOptions {
                command: Path::new("npx"),
                args: &args,
                env: &env,
                data_dir: &data_dir,
                normal_init_timeout: ACP_INIT_TIMEOUT,
                cold_init_timeout: ACP_COLD_NPX_INIT_TIMEOUT,
                max_attempts: 3,
                cache_roots: Some(vec![npx_root.clone()]),
                can_retry_offline_after_failure: true,
            },
            |attempt: NpxStartupAttempt<'_>| {
                seen_args.push(attempt.args.to_vec());
                if attempt.attempt == 1 {
                    Err((
                        AcpFailure::ProcessSpawn {
                            command: "npx".to_string(),
                            detail: "EAI_AGAIN registry unavailable".to_string(),
                            os_errno: None,
                        },
                        "npm ERR! network EAI_AGAIN".to_string(),
                    ))
                } else {
                    Ok("ok-offline")
                }
            },
        )
        .expect("offline fallback succeeds");
        assert_eq!(res, "ok-offline");
        assert_eq!(seen_args[1][0], "--offline");

        // Exact version cold stale metadata -> `--prefer-online`.
        fs::remove_dir_all(&cached_dir).unwrap();
        let exact_args = vec![
            NPX_CACHE_MODE_ARG.to_string(),
            "-y".to_string(),
            "@acme/acp-agent@2.0.0".to_string(),
        ];
        let mut seen_exact = Vec::new();
        let res2 = run_npx_startup_with_recovery(
            &NpxRecoveryOptions {
                command: Path::new("npx"),
                args: &exact_args,
                env: &env,
                data_dir: &data_dir,
                normal_init_timeout: ACP_INIT_TIMEOUT,
                cold_init_timeout: ACP_COLD_NPX_INIT_TIMEOUT,
                max_attempts: 3,
                cache_roots: Some(vec![npx_root.clone()]),
                can_retry_offline_after_failure: false,
            },
            |attempt| {
                seen_exact.push((attempt.args.to_vec(), attempt.init_timeout));
                if attempt.attempt == 1 {
                    Err((
                        AcpFailure::ProcessCrashed {
                            exit: Some(1),
                            phase: lody_ports::AcpPhase::Initialize,
                            stderr_tail: "ETARGET No matching version found".to_string(),
                        },
                        "npm ERR! code ETARGET".to_string(),
                    ))
                } else {
                    Ok("ok-online")
                }
            },
        )
        .expect("--prefer-online retry succeeds");
        assert_eq!(res2, "ok-online");
        assert_eq!(seen_exact[0].1, ACP_COLD_NPX_INIT_TIMEOUT);
        assert!(seen_exact[1].0.iter().any(|a| a == "--prefer-online"));

        // Corrupt `_npx/<hash>` cache purge before retry.
        fs::create_dir_all(&cached_dir).unwrap();
        fs::write(cached_dir.join("package.json"), "{broken").unwrap();
        let corrupted_hint_args = vec![
            NPX_CACHE_MODE_ARG.to_string(),
            "-y".to_string(),
            "@acme/acp-agent@2.0.0".to_string(),
        ];
        let purged_ok = run_npx_startup_with_recovery(
            &NpxRecoveryOptions {
                command: Path::new("npx"),
                args: &corrupted_hint_args,
                env: &env,
                data_dir: &data_dir,
                normal_init_timeout: ACP_INIT_TIMEOUT,
                cold_init_timeout: ACP_COLD_NPX_INIT_TIMEOUT,
                max_attempts: 3,
                cache_roots: Some(vec![npx_root]),
                can_retry_offline_after_failure: false,
            },
            |attempt| {
                if attempt.attempt == 1 {
                    Err((
                        AcpFailure::ProcessCrashed {
                            exit: Some(1),
                            phase: lody_ports::AcpPhase::Initialize,
                            stderr_tail: "ENOTEMPTY: directory not empty".to_string(),
                        },
                        format!("ENOTEMPTY in {}", cached_dir.display()),
                    ))
                } else {
                    Ok("purged-and-recovered")
                }
            },
        )
        .expect("cache purge retry succeeds");
        assert_eq!(purged_ok, "purged-and-recovered");
        assert!(
            !cached_dir.exists(),
            "corrupt _npx cache dir must be removed"
        );
    }

    #[test]
    fn env_pipeline_scrubs_claude_conflicts_and_sets_proxy_npm_and_strips_electron_vars() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let data_dir = temp.path().join("data");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&data_dir).unwrap();

        let mut host_env = BTreeMap::new();
        host_env.insert("HOME".to_string(), home.to_string_lossy().into_owned());
        host_env.insert("ELECTRON_RUN_AS_NODE".to_string(), "1".to_string());
        host_env.insert(
            "LODY_ELECTRON_SESSION_TOKEN".to_string(),
            "secret-tok".to_string(),
        );
        host_env.insert(
            "LODY_ELECTRON_SESSION_USER_ID".to_string(),
            "u1".to_string(),
        );
        host_env.insert("NO_PROXY".to_string(), "example.com,localhost".to_string());
        host_env.insert("ANTHROPIC_API_KEY".to_string(), "sk-host".to_string());
        host_env.insert("CLAUDE_CODE_USE_BEDROCK".to_string(), "1".to_string());
        host_env.insert(
            "ANTHROPIC_BEDROCK_BASE_URL".to_string(),
            "https://bedrock.invalid".to_string(),
        );
        host_env.insert(
            "CLAUDE_CONFIG_DIR".to_string(),
            "~/.claude-host".to_string(),
        );

        let mut user_explicit_env = BTreeMap::new();
        user_explicit_env.insert(
            "ANTHROPIC_BASE_URL".to_string(),
            "https://proxy.local".to_string(),
        );

        let mut launch_env = BTreeMap::new();
        launch_env.insert(
            "CLAUDE_CONFIG_DIR".to_string(),
            "~/custom-claude".to_string(),
        );

        let out = env_pipeline::apply_env_pipeline(&env_pipeline::EnvPipelineInput {
            cli_type: "builtin",
            agent_type: "claude",
            command: Path::new("npx"),
            cwd: None,
            data_dir: &data_dir,
            host_env: &host_env,
            user_explicit_env: &user_explicit_env,
            login_shell_env: None,
            launch_env: &launch_env,
            gh_shim_session_bin_root: None,
            dsh_node_resolver: None,
        })
        .expect("env pipeline succeeds");

        assert!(!out.contains_key("ELECTRON_RUN_AS_NODE"));
        assert!(!out.contains_key("LODY_ELECTRON_SESSION_TOKEN"));
        assert!(!out.contains_key("LODY_ELECTRON_SESSION_USER_ID"));
        assert!(!out.contains_key("ANTHROPIC_API_KEY"));
        assert!(!out.contains_key("CLAUDE_CODE_USE_BEDROCK"));
        assert!(!out.contains_key("ANTHROPIC_BEDROCK_BASE_URL"));
        assert_eq!(
            out.get("ANTHROPIC_BASE_URL").map(String::as_str),
            Some("https://proxy.local")
        );
        assert_eq!(
            out.get("CLAUDE_CONFIG_DIR").map(String::as_str),
            Some(home.join("custom-claude").to_string_lossy().as_ref())
        );
        let no_proxy = out.get("NO_PROXY").expect("NO_PROXY present");
        assert!(no_proxy.contains("127.0.0.1"));
        assert!(no_proxy.contains("::1"));
        assert_eq!(no_proxy.matches("localhost").count(), 1);
        assert_eq!(
            out.get("npm_config_cache").map(String::as_str),
            Some(data_dir.join("npm-cache").to_string_lossy().as_ref())
        );
    }

    #[test]
    fn dsh_model_override_changes_source_version_and_kimi_override_prepends_shared_node() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let data_dir = temp.path().join("data");
        let dist = temp.path().join("dist");
        seed_bundled_adapters(&dist);
        let custom_kimi = temp.path().join("custom-kimi");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&data_dir).unwrap();
        fs::write(&custom_kimi, "#!/usr/bin/env node\n").unwrap();
        crate::node_runtime::seed_cached_node(&data_dir);

        let installer = crate::ManagedArtifactInstaller::new(ManagedArtifactSource::Disabled)
            .with_launch_paths(base_test_env(&home, &data_dir));
        let base_env = installer.launch_paths;
        let in_flight = InFlightRegistry::default();
        let source = ManagedArtifactSource::Disabled;
        let noop_progress = |_p: AcpBinaryProgress| {};
        let dsh_node = |_env: &BTreeMap<String, String>, _cwd: Option<&Path>| {
            Ok("/usr/local/bin/node".to_string())
        };

        let mut env_a = BTreeMap::new();
        env_a.insert("DEEPSEEK_API_KEY".to_string(), "sk-test".to_string());
        env_a.insert(
            "ACP_EXTENSION_DSH_MODELS".to_string(),
            r#"{"m-a":{"label":"A"}}"#.to_string(),
        );
        let cfg_a = make_config("builtin", "deepseek", None, env_a);
        let mut req_a = LaunchRequest::new(
            &in_flight,
            &source,
            &data_dir,
            None,
            &cfg_a,
            &base_env,
            &noop_progress,
        );
        req_a.data_dir = Some(&data_dir);
        req_a.bundled_dist_dir = Some(&dist);
        req_a.dsh_node_resolver = Some(&dsh_node);
        let res_a = resolve(&req_a).expect("resolve dsh A");

        let mut env_b = BTreeMap::new();
        env_b.insert("DEEPSEEK_API_KEY".to_string(), "sk-test".to_string());
        env_b.insert(
            "ACP_EXTENSION_DSH_MODELS".to_string(),
            r#"{"m-b":{"label":"B"}}"#.to_string(),
        );
        let cfg_b = make_config("builtin", "deepseek", None, env_b);
        let mut req_b = LaunchRequest::new(
            &in_flight,
            &source,
            &data_dir,
            None,
            &cfg_b,
            &base_env,
            &noop_progress,
        );
        req_b.data_dir = Some(&data_dir);
        req_b.bundled_dist_dir = Some(&dist);
        req_b.dsh_node_resolver = Some(&dsh_node);
        let res_b = resolve(&req_b).expect("resolve dsh B");
        assert_ne!(
            res_a.source_version, res_b.source_version,
            "DSH source_version must change when ACP_EXTENSION_DSH_MODELS changes"
        );

        let kimi_cfg = make_config(
            "builtin",
            "kimi",
            Some(json!({ "kimiPath": custom_kimi.to_string_lossy() })),
            BTreeMap::new(),
        );
        let mut kimi_req = LaunchRequest::new(
            &in_flight,
            &source,
            &data_dir,
            None,
            &kimi_cfg,
            &base_env,
            &noop_progress,
        );
        kimi_req.data_dir = Some(&data_dir);
        let kimi_res = resolve(&kimi_req).expect("resolve kimi custom path");
        assert_eq!(kimi_res.command, custom_kimi);
        if crate::node_runtime::EMBEDDED {
            let expected_node = crate::node_runtime::ensure(&data_dir, &source, None).unwrap();
            assert_eq!(
                std::env::split_paths(&kimi_res.env["PATH"])
                    .next()
                    .as_deref(),
                expected_node.parent(),
                "custom kimiPath under EMBEDDED mode must still have shared Node on PATH"
            );
            let auth_launch = builtin::resolve_builtin_auth_launch(
                &in_flight,
                &source,
                &data_dir,
                None,
                &kimi_cfg,
                &base_env,
                &noop_progress,
            )
            .expect("resolve kimi auth launch")
            .expect("kimi has login auth launch");
            assert_eq!(auth_launch.command, custom_kimi);
            assert_eq!(
                std::env::split_paths(&auth_launch.env["PATH"])
                    .next()
                    .as_deref(),
                expected_node.parent()
            );
        }
    }

    #[test]
    fn find_js_adapter_entry_resolves_nested_cargo_target_dir_and_env_overrides() {
        let temp = tempfile::tempdir().unwrap();
        let apps = temp.path().join("apps");
        let dist = apps.join("cli/dist");
        let dist_dev = apps.join("cli/dist-dev");
        let override_dir = temp.path().join("override-dist");
        let nested_exe = apps.join("cli-rs/target/e2ee-local/debug/lody");
        let triple_exe = apps.join("cli-rs/target/e2ee-local/aarch64-apple-darwin/debug/lody");

        fs::create_dir_all(&dist_dev).unwrap();
        fs::create_dir_all(&override_dir).unwrap();
        fs::create_dir_all(nested_exe.parent().unwrap()).unwrap();
        fs::create_dir_all(triple_exe.parent().unwrap()).unwrap();

        let empty_env = BTreeMap::new();
        let err = find_js_adapter_entry_with_exe(
            "sorbet-control.js",
            None,
            &empty_env,
            Some(&nested_exe),
        )
        .expect_err("missing adapter must return BundledAdapter");
        assert_eq!(
            err,
            AcpFailure::RuntimeMissing(MissingRuntime::BundledAdapter {
                file: "sorbet-control.js".to_string(),
            })
        );

        let dev_entry = dist_dev.join("sorbet-control.js");
        fs::write(&dev_entry, "// dev\n").unwrap();
        assert_eq!(
            find_js_adapter_entry_with_exe(
                "sorbet-control.js",
                None,
                &empty_env,
                Some(&nested_exe)
            )
            .unwrap(),
            dev_entry
        );

        fs::create_dir_all(&dist).unwrap();
        let dist_entry = dist.join("sorbet-control.js");
        fs::write(&dist_entry, "// dist\n").unwrap();
        assert_eq!(
            find_js_adapter_entry_with_exe(
                "sorbet-control.js",
                None,
                &empty_env,
                Some(&nested_exe)
            )
            .unwrap(),
            dist_entry
        );
        assert_eq!(
            find_js_adapter_entry_with_exe(
                "sorbet-control.js",
                None,
                &empty_env,
                Some(&triple_exe)
            )
            .unwrap(),
            dist_entry
        );

        let override_entry = override_dir.join("sorbet-control.js");
        fs::write(&override_entry, "// override\n").unwrap();
        let override_env = BTreeMap::from([(
            "LODY_ACP_DIST_DIR".to_string(),
            override_dir.to_string_lossy().into_owned(),
        )]);
        assert_eq!(
            find_js_adapter_entry_with_exe(
                "sorbet-control.js",
                None,
                &override_env,
                Some(&nested_exe)
            )
            .unwrap(),
            override_entry
        );

        let installed_root = tempfile::tempdir().unwrap();
        let installed_exe = installed_root
            .path()
            .join("Program Files/Lody/resources/bin/lody");
        let planted_dist = installed_root.path().join("cli/dist");
        fs::create_dir_all(installed_exe.parent().unwrap()).unwrap();
        fs::create_dir_all(&planted_dist).unwrap();
        fs::write(planted_dist.join("sorbet-control.js"), "// planted\n").unwrap();
        let err = find_js_adapter_entry_with_exe(
            "sorbet-control.js",
            None,
            &empty_env,
            Some(&installed_exe),
        )
        .expect_err("installed binary must not probe arbitrary ancestor cli/dist");
        assert_eq!(
            err,
            AcpFailure::RuntimeMissing(MissingRuntime::BundledAdapter {
                file: "sorbet-control.js".to_string(),
            })
        );
    }

    #[test]
    fn find_sorbet_stdio_entry_resolves_nested_cargo_target_dir() {
        let temp = tempfile::tempdir().unwrap();
        let apps = temp.path().join("apps");
        let stdio_dir = apps.join("cli/dist/node_modules/@sorbetai/acp/dist");
        let nested_exe = apps.join("cli-rs/target/e2ee-local/debug/lody");
        fs::create_dir_all(&stdio_dir).unwrap();
        fs::create_dir_all(nested_exe.parent().unwrap()).unwrap();
        let stdio_entry = stdio_dir.join("stdio-cli.js");
        fs::write(&stdio_entry, "// stdio\n").unwrap();

        let empty_env = BTreeMap::new();
        assert_eq!(
            find_sorbet_stdio_entry_with_exe(None, &empty_env, Some(&nested_exe)).unwrap(),
            stdio_entry
        );
    }
}
