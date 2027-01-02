use crate::launch::env_pipeline;
use crate::launch::magpie;
use crate::launch::{LaunchRequest, find_js_adapter_entry, find_sorbet_stdio_entry};
use crate::managed_runtime::{
    InFlightRegistry, install_acp_binary_deduped, pi_extensions_supported, query_acp_binary_status,
    target_manifest_version_for_agent,
};
use lody_ports::{
    AcpBinaryProgress, AcpFailure, AcpOp, AgentConfigRecord, ManagedArtifactSource, MissingRuntime,
};
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

const BUILTIN_ACP_LAUNCH_JSON: &str =
    include_str!("../../../../../../packages/shared/src/acp/builtin-acp-launch.json");

const PI_EXTENSIONS_MAX_SELECTIONS: usize = 32;
const PI_EXTENSION_PATH_MAX_LENGTH: usize = 4096;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuiltinAuthArgs {
    #[serde(default)]
    pub login: Option<Vec<String>>,
    #[serde(default)]
    pub status: Option<Vec<String>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuiltinLaunchSpec {
    pub agent_type: String,
    pub kind: String,
    #[serde(default)]
    pub adapter_file: Option<String>,
    #[serde(default)]
    pub runtime_name: Option<String>,
    #[serde(default)]
    pub override_key: Option<String>,
    #[serde(default)]
    pub exe_env_key: Option<String>,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub package_name: Option<String>,
    #[serde(default)]
    pub package_version: Option<String>,
    #[serde(default)]
    pub default_args: Vec<String>,
    #[serde(default)]
    pub static_env: BTreeMap<String, String>,
    #[serde(default)]
    pub auth_args: Option<BuiltinAuthArgs>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BuiltinLaunchCatalog {
    builtins: Vec<BuiltinLaunchSpec>,
}

pub fn builtin_launch_specs() -> &'static [BuiltinLaunchSpec] {
    static SPECS: OnceLock<Vec<BuiltinLaunchSpec>> = OnceLock::new();
    SPECS
        .get_or_init(|| {
            let parsed: BuiltinLaunchCatalog = serde_json::from_str(BUILTIN_ACP_LAUNCH_JSON)
                .unwrap_or(BuiltinLaunchCatalog {
                    builtins: Vec::new(),
                });
            parsed.builtins
        })
        .as_slice()
}

pub fn find_builtin_spec(agent_type: &str) -> Option<&'static BuiltinLaunchSpec> {
    builtin_launch_specs()
        .iter()
        .find(|spec| spec.agent_type == agent_type)
}

#[derive(Debug, Clone)]
pub struct ResolvedBuiltinRaw {
    pub command: PathBuf,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub source_version: String,
    pub is_npx: bool,
}

#[derive(Debug, Clone)]
pub struct ResolvedBuiltinAuthLaunch {
    pub command: PathBuf,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub cwd: Option<PathBuf>,
}

pub fn trim_override(
    overrides: Option<&Value>,
    key: &str,
    home_dir: Option<&Path>,
) -> Option<String> {
    overrides
        .and_then(|v| v.get(key))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| env_pipeline::expand_home_path(s, home_dir))
}

fn override_source_version_suffix(overrides: Option<&Value>) -> String {
    let Some(obj) = overrides.and_then(Value::as_object) else {
        return String::new();
    };
    let has_override = obj.iter().any(|(k, v)| {
        if k == "antigravitySkipPermissions" {
            return false;
        }
        match v {
            Value::String(s) => !s.trim().is_empty(),
            Value::Array(arr) => !arr.is_empty(),
            _ => false,
        }
    });
    if !has_override {
        return String::new();
    }
    serde_json::to_string(obj)
        .map(|s| format!("+override:{s}"))
        .unwrap_or_default()
}

fn ensure_managed_binary_for_launch(
    registry: &InFlightRegistry,
    source: &ManagedArtifactSource,
    install_root: &Path,
    proxy_url: Option<&str>,
    runtime_name: &str,
    require_current: bool,
    on_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
) -> Result<(String, Option<String>), AcpFailure> {
    let st = query_acp_binary_status(registry, install_root, runtime_name);
    let target_ver = target_manifest_version_for_agent(runtime_name);
    if st.status == "installed"
        && let Some(cmd) = st.command
    {
        let update_available = target_ver
            .as_ref()
            .is_some_and(|tv| st.version.as_deref() != Some(tv.as_str()));
        if !require_current || !update_available {
            if update_available {
                let bg_reg = registry.clone();
                let bg_source = source.clone();
                let bg_root = install_root.to_path_buf();
                let bg_proxy = proxy_url.map(ToOwned::to_owned);
                let bg_agent = runtime_name.to_string();
                std::thread::spawn(move || {
                    let noop = |_p: AcpBinaryProgress| {};
                    let outcome = install_acp_binary_deduped(
                        &bg_reg,
                        &bg_source,
                        &bg_root,
                        bg_proxy.as_deref(),
                        &bg_agent,
                        &noop,
                    );
                    if !outcome.success {
                        lody_telemetry::tracing::warn!(
                            op = "acp.bg_binary_refresh",
                            agent_type = %bg_agent,
                            error = ?outcome.error,
                            "background ACP binary refresh failed"
                        );
                    }
                });
            }
            return Ok((cmd, st.version));
        }
    }

    let out = install_acp_binary_deduped(
        registry,
        source,
        install_root,
        proxy_url,
        runtime_name,
        on_progress,
    );
    if out.success
        && let Some(cmd) = out.command
    {
        return Ok((cmd, out.version));
    }
    Err(AcpFailure::RuntimeMissing(MissingRuntime::ManagedRuntime {
        runtime: runtime_name.to_string(),
        detail: out
            .error
            .unwrap_or_else(|| format!("Failed to prepare managed runtime for '{runtime_name}'")),
    }))
}

fn parse_pi_extensions(overrides: Option<&Value>) -> Result<Vec<String>, AcpFailure> {
    let Some(raw) = overrides.and_then(|o| o.get("piExtensions")) else {
        return Ok(Vec::new());
    };
    let Some(arr) = raw.as_array() else {
        return Err(AcpFailure::LaunchConfig {
            agent_type: "pi".to_string(),
            detail: "piExtensions must be an array of strings".to_string(),
        });
    };
    if arr.len() > PI_EXTENSIONS_MAX_SELECTIONS {
        return Err(AcpFailure::LaunchConfig {
            agent_type: "pi".to_string(),
            detail: format!("piExtensions exceeds max {PI_EXTENSIONS_MAX_SELECTIONS} entries"),
        });
    }
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(s) = item.as_str() else {
            return Err(AcpFailure::LaunchConfig {
                agent_type: "pi".to_string(),
                detail: "piExtensions entries must be strings".to_string(),
            });
        };
        let trimmed = s.trim();
        if trimmed.is_empty() || s.len() > PI_EXTENSION_PATH_MAX_LENGTH {
            return Err(AcpFailure::LaunchConfig {
                agent_type: "pi".to_string(),
                detail: "piExtensions contains an empty or oversized path".to_string(),
            });
        }
        out.push(s.to_string());
    }
    Ok(out)
}

pub(crate) fn resolve_builtin_raw(
    req: &LaunchRequest<'_>,
    data_dir: &Path,
    home_dir: Option<&Path>,
    pi_ext_supported: bool,
) -> Result<ResolvedBuiltinRaw, AcpFailure> {
    let spec = find_builtin_spec(&req.config.agent_type).ok_or_else(|| {
        AcpFailure::Unsupported(AcpOp::AgentType {
            cli_type: req.config.cli_type.clone(),
            agent_type: req.config.agent_type.clone(),
        })
    })?;
    let overrides = req.config.runtime_overrides.as_ref();
    let override_suffix = override_source_version_suffix(overrides);
    let mut env = BTreeMap::new();
    for (k, v) in &spec.static_env {
        env.insert(k.clone(), v.clone());
    }

    let mut raw = match spec.kind.as_str() {
        "managed-binary" => {
            let runtime_name = spec.runtime_name.as_deref().unwrap_or(&spec.agent_type);
            let override_path = spec
                .override_key
                .as_deref()
                .and_then(|k| trim_override(overrides, k, home_dir));
            let (cmd, ver) = match override_path {
                Some(p) => (p, None),
                None => ensure_managed_binary_for_launch(
                    req.registry,
                    req.source,
                    req.install_root,
                    req.proxy_url,
                    runtime_name,
                    false,
                    req.on_progress,
                )?,
            };
            let mut args = spec.default_args.clone();
            if spec.agent_type == "antigravity"
                && overrides
                    .and_then(|o| o.get("antigravitySkipPermissions"))
                    .and_then(Value::as_bool)
                    == Some(true)
            {
                args.push("--dangerously-skip-permissions".to_string());
            }
            args.extend(req.extra_args.iter().cloned());
            let source_version = match ver {
                Some(v) => format!("builtin-{}:{v}{override_suffix}", spec.agent_type),
                None => format!("builtin-{}:override{override_suffix}", spec.agent_type),
            };
            ResolvedBuiltinRaw {
                command: PathBuf::from(cmd),
                args,
                env,
                source_version,
                is_npx: false,
            }
        }
        "managed-node-script" => {
            let runtime_name = spec.runtime_name.as_deref().unwrap_or(&spec.agent_type);
            let override_path = spec
                .override_key
                .as_deref()
                .and_then(|k| trim_override(overrides, k, home_dir));
            let (command, args, source_version) = match override_path {
                Some(p) => {
                    let mut args = spec.default_args.clone();
                    args.extend(req.extra_args.iter().cloned());
                    (
                        PathBuf::from(p),
                        args,
                        format!("builtin-{}:override{override_suffix}", spec.agent_type),
                    )
                }
                None => {
                    let (script_cmd, ver) = ensure_managed_binary_for_launch(
                        req.registry,
                        req.source,
                        req.install_root,
                        req.proxy_url,
                        runtime_name,
                        false,
                        req.on_progress,
                    )?;
                    let mut args =
                        Vec::with_capacity(1 + spec.default_args.len() + req.extra_args.len());
                    args.push(script_cmd);
                    args.extend(spec.default_args.iter().cloned());
                    args.extend(req.extra_args.iter().cloned());
                    let sv = format!(
                        "builtin-{}:{}{override_suffix}",
                        spec.agent_type,
                        ver.as_deref().unwrap_or("managed")
                    );
                    (PathBuf::from("node"), args, sv)
                }
            };
            ResolvedBuiltinRaw {
                command,
                args,
                env,
                source_version,
                is_npx: false,
            }
        }
        "managed-adapter-node" => {
            let runtime_name = spec.runtime_name.as_deref().unwrap_or(&spec.agent_type);
            let extensions = parse_pi_extensions(overrides)?;
            if !extensions.is_empty() && !pi_ext_supported {
                return Err(AcpFailure::Unsupported(AcpOp::PiExtensions));
            }
            let (adapter_cmd, ver) = ensure_managed_binary_for_launch(
                req.registry,
                req.source,
                req.install_root,
                req.proxy_url,
                runtime_name,
                !extensions.is_empty(),
                req.on_progress,
            )?;
            if let Some(exe_env) = spec.exe_env_key.as_deref() {
                let pi_path = spec
                    .override_key
                    .as_deref()
                    .and_then(|k| trim_override(overrides, k, home_dir))
                    .unwrap_or_default();
                env.insert(exe_env.to_string(), pi_path);
            }
            let mut args = vec![adapter_cmd];
            for ext in extensions {
                args.push("-e".to_string());
                args.push(ext);
            }
            args.extend(spec.default_args.iter().cloned());
            args.extend(req.extra_args.iter().cloned());
            let source_version = format!(
                "builtin-{}:{}{override_suffix}",
                spec.agent_type,
                ver.as_deref().unwrap_or("managed")
            );
            ResolvedBuiltinRaw {
                command: PathBuf::from("node"),
                args,
                env,
                source_version,
                is_npx: false,
            }
        }
        "managed-with-adapter" => {
            let adapter_file =
                spec.adapter_file
                    .as_deref()
                    .ok_or_else(|| AcpFailure::LaunchConfig {
                        agent_type: spec.agent_type.clone(),
                        detail: "missing adapterFile in builtin launch spec".to_string(),
                    })?;
            let adapter_entry =
                find_js_adapter_entry(adapter_file, req.bundled_dist_dir, req.base_env)?;
            let runtime_name = spec.runtime_name.as_deref().unwrap_or(&spec.agent_type);
            let override_path = spec
                .override_key
                .as_deref()
                .and_then(|k| trim_override(overrides, k, home_dir));
            let (bin_cmd, ver) = match override_path {
                Some(p) => (p, None),
                None => ensure_managed_binary_for_launch(
                    req.registry,
                    req.source,
                    req.install_root,
                    req.proxy_url,
                    runtime_name,
                    false,
                    req.on_progress,
                )?,
            };
            if let Some(exe_env) = spec.exe_env_key.as_deref() {
                env.insert(exe_env.to_string(), bin_cmd);
            }
            let mut args = Vec::with_capacity(1 + spec.default_args.len() + req.extra_args.len());
            args.push(adapter_entry.to_string_lossy().into_owned());
            args.extend(spec.default_args.iter().cloned());
            args.extend(req.extra_args.iter().cloned());
            let source_version = format!(
                "builtin-{}-acp:{}{override_suffix}",
                spec.agent_type,
                ver.as_deref().unwrap_or("override")
            );
            ResolvedBuiltinRaw {
                command: PathBuf::from("node"),
                args,
                env,
                source_version,
                is_npx: false,
            }
        }
        "bundled-adapter-node" => {
            let adapter_file =
                spec.adapter_file
                    .as_deref()
                    .ok_or_else(|| AcpFailure::LaunchConfig {
                        agent_type: spec.agent_type.clone(),
                        detail: "missing adapterFile in builtin launch spec".to_string(),
                    })?;
            let adapter_entry =
                find_js_adapter_entry(adapter_file, req.bundled_dist_dir, req.base_env)?;
            let mut args = Vec::new();
            #[cfg(feature = "embedded-js")]
            if spec.agent_type == "minimax"
                && !["MINIMAX_CODE_PATH", "MCODE_PATH"]
                    .iter()
                    .any(|k| req.config.env.contains_key(*k) || req.base_env.contains_key(*k))
            {
                let package = include_str!("../../../../target/node-assets/minimax-package.txt");
                args.extend([
                    "--prefer-offline".to_owned(),
                    "-y".to_owned(),
                    format!("--package={package}"),
                    "node".to_owned(),
                ]);
            }
            let is_npx = !args.is_empty();
            args.push(adapter_entry.to_string_lossy().into_owned());
            args.extend(spec.default_args.iter().cloned());
            args.extend(req.extra_args.iter().cloned());
            ResolvedBuiltinRaw {
                command: PathBuf::from(if is_npx { "npx" } else { "node" }),
                args,
                env,
                source_version: match (&spec.package_version, &spec.command) {
                    (Some(version), Some(cli)) => {
                        format!("builtin-{}-acp:{version}+local-{cli}", spec.agent_type)
                    }
                    _ => format!("builtin-{}:bundled", spec.agent_type),
                },
                is_npx,
            }
        }
        "deepseek-harness" => {
            let adapter_file = spec.adapter_file.as_deref().unwrap_or("deepseek-acp.js");
            let adapter_entry =
                find_js_adapter_entry(adapter_file, req.bundled_dist_dir, req.base_env)?;
            let mut merged_for_dsh = req.base_env.clone();
            for (k, v) in &req.config.env {
                merged_for_dsh.insert(k.clone(), v.clone());
            }
            let dsh = crate::launch::deepseek::resolve_deepseek_harness_launch(
                &adapter_entry,
                Some(&req.config.id),
                data_dir,
                &merged_for_dsh,
                home_dir,
                req.extra_args,
            )?;
            for (k, v) in dsh.env {
                env.insert(k, v);
            }
            ResolvedBuiltinRaw {
                command: dsh.command,
                args: dsh.args,
                env,
                source_version: dsh.source_version,
                is_npx: true,
            }
        }
        "sorbet-connector" => {
            // Sorbet resolves its own store: `SORBET_DATA_DIR`, then `~/.sorbet`.
            let entry = find_sorbet_stdio_entry(req.bundled_dist_dir, req.base_env);
            let pkg_name = spec
                .package_name
                .as_deref()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| AcpFailure::LaunchConfig {
                    agent_type: spec.agent_type.clone(),
                    detail: "missing packageName in builtin launch spec".to_string(),
                })?;
            let pkg_ver = spec
                .package_version
                .as_deref()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| AcpFailure::LaunchConfig {
                    agent_type: spec.agent_type.clone(),
                    detail: "missing packageVersion in builtin launch spec".to_string(),
                })?;
            let (command, mut args, is_npx) = match entry {
                Ok(path) => ("node", vec![path.to_string_lossy().into_owned()], false),
                Err(_) if crate::node_runtime::EMBEDDED => (
                    "npx",
                    vec![
                        "--prefer-offline".into(),
                        "-y".into(),
                        format!("--package={pkg_name}@{pkg_ver}"),
                        "sorbet-acp".into(),
                    ],
                    true,
                ),
                Err(e) => return Err(e),
            };
            args.extend(spec.default_args.iter().cloned());
            args.extend(req.extra_args.iter().cloned());
            ResolvedBuiltinRaw {
                command: PathBuf::from(command),
                args,
                env,
                source_version: format!("builtin-sorbet:{pkg_name}@{pkg_ver}+auth-discovery:1"),
                is_npx,
            }
        }
        "local-cli" => {
            let cmd = spec.command.as_deref().unwrap_or(&spec.agent_type);
            let mut args = spec.default_args.clone();
            args.extend(req.extra_args.iter().cloned());
            let source_version = if spec.agent_type == "bub" {
                "builtin-bub:acp".to_string()
            } else if spec.agent_type == "dimcode" {
                "builtin-dimcode:local-acp".to_string()
            } else {
                format!("builtin-{}:local-acp", spec.agent_type)
            };
            ResolvedBuiltinRaw {
                command: PathBuf::from(cmd),
                args,
                env,
                source_version,
                is_npx: false,
            }
        }
        other => {
            return Err(AcpFailure::LaunchConfig {
                agent_type: spec.agent_type.clone(),
                detail: format!("unknown builtin launch kind '{other}'"),
            });
        }
    };

    if let Some(gateway) = req
        .magpie_gateway_url
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let base_gw = magpie::normalize_magpie_gateway(gateway)?;
        let overlay = magpie::prepare_magpie_runtime(
            &req.config.agent_type,
            &base_gw,
            data_dir,
            home_dir,
            req.magpie_fetcher,
        )?;
        for (k, v) in overlay.env {
            raw.env.insert(k, v);
        }
        raw.args.extend(overlay.args);
        let gw_hash = magpie::magpie_gateway_hash(&base_gw);
        if !override_suffix.is_empty() && raw.source_version.ends_with(&override_suffix) {
            let prefix = &raw.source_version[..raw.source_version.len() - override_suffix.len()];
            raw.source_version = format!("{prefix}+magpie-v1:{gw_hash}{override_suffix}");
        } else {
            raw.source_version = format!("{}+magpie-v1:{gw_hash}", raw.source_version);
        }
    }

    Ok(raw)
}

pub fn resolve_builtin(
    req: &LaunchRequest<'_>,
    data_dir: &Path,
    home_dir: Option<&Path>,
) -> Result<ResolvedBuiltinRaw, AcpFailure> {
    resolve_builtin_raw(req, data_dir, home_dir, pi_extensions_supported())
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn resolve_builtin_auth_launch(
    registry: &InFlightRegistry,
    source: &ManagedArtifactSource,
    install_root: &Path,
    proxy_url: Option<&str>,
    config: &AgentConfigRecord,
    base_env: &BTreeMap<String, String>,
    on_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
) -> Result<Option<ResolvedBuiltinAuthLaunch>, AcpFailure> {
    if config.cli_type != "builtin" {
        return Ok(None);
    }
    let Some(spec) = find_builtin_spec(&config.agent_type) else {
        return Ok(None);
    };
    let Some(auth_args) = &spec.auth_args else {
        return Ok(None);
    };
    let Some(login_args) = &auth_args.login else {
        return Ok(None);
    };

    let overrides = config.runtime_overrides.as_ref();
    let home_dir = env_pipeline::infer_home_dir(base_env)
        .or_else(|| env_pipeline::infer_home_dir(&config.env));
    let data_dir = install_root
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .map(Path::to_path_buf)
        .or_else(|| home_dir.as_ref().map(|h| h.join(".lody-oss")))
        .unwrap_or_else(|| PathBuf::from(".lody-oss"));

    let mut launch_env = BTreeMap::new();
    for (k, v) in &spec.static_env {
        launch_env.insert(k.clone(), v.clone());
    }

    let runtime_name = spec.runtime_name.as_deref().unwrap_or(&spec.agent_type);
    let override_path = spec
        .override_key
        .as_deref()
        .and_then(|k| trim_override(overrides, k, home_dir.as_deref()));

    let (command, args, managed_node_bin) = if spec.kind == "managed-node-script" {
        match override_path {
            Some(p) => {
                let managed_node_bin = if crate::node_runtime::EMBEDDED {
                    let exe = crate::node_runtime::ensure(install_root, source, proxy_url)
                        .map_err(|e| AcpFailure::LaunchConfig {
                            agent_type: config.agent_type.clone(),
                            detail: e.message,
                        })?;
                    exe.parent().map(Path::to_path_buf)
                } else {
                    None
                };
                (PathBuf::from(p), login_args.clone(), managed_node_bin)
            }
            None => {
                let (script_cmd, _) = ensure_managed_binary_for_launch(
                    registry,
                    source,
                    install_root,
                    proxy_url,
                    runtime_name,
                    false,
                    on_progress,
                )?;
                let mut args = Vec::with_capacity(1 + login_args.len());
                args.push(script_cmd);
                args.extend(login_args.iter().cloned());
                if crate::node_runtime::EMBEDDED {
                    let exe = crate::node_runtime::ensure(install_root, source, proxy_url)
                        .map_err(|e| AcpFailure::LaunchConfig {
                            agent_type: config.agent_type.clone(),
                            detail: e.message,
                        })?;
                    let bin_dir = exe.parent().map(Path::to_path_buf);
                    (exe, args, bin_dir)
                } else {
                    (PathBuf::from("node"), args, None)
                }
            }
        }
    } else {
        let (cmd, _) = match override_path {
            Some(p) => (p, None),
            None => ensure_managed_binary_for_launch(
                registry,
                source,
                install_root,
                proxy_url,
                runtime_name,
                false,
                on_progress,
            )?,
        };
        (PathBuf::from(cmd), login_args.clone(), None)
    };

    let cached_login_shell_env = crate::login_shell_env::get_cached_login_shell_env();
    let mut env = env_pipeline::apply_env_pipeline(&env_pipeline::EnvPipelineInput {
        cli_type: &config.cli_type,
        agent_type: &config.agent_type,
        command: &command,
        cwd: home_dir.as_deref(),
        data_dir: &data_dir,
        host_env: base_env,
        user_explicit_env: &config.env,
        login_shell_env: cached_login_shell_env.as_ref(),
        launch_env: &launch_env,
        gh_shim_session_bin_root: None,
        dsh_node_resolver: None,
    })?;
    if let Some(bin) = managed_node_bin {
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

    Ok(Some(ResolvedBuiltinAuthLaunch {
        command,
        args,
        env,
        cwd: home_dir,
    }))
}
