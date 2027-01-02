use crate::launch::{deepseek, npx};
use lody_ports::AcpFailure;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Component, Path, PathBuf};

const ELECTRON_SESSION_TOKEN_ENV: &str = "LODY_ELECTRON_SESSION_TOKEN";
const ELECTRON_SESSION_USER_ID_ENV: &str = "LODY_ELECTRON_SESSION_USER_ID";
const ELECTRON_RUN_AS_NODE_ENV: &str = "ELECTRON_RUN_AS_NODE";
const LOOPBACK_NO_PROXY_HOSTS: [&str; 3] = ["localhost", "127.0.0.1", "::1"];

const AGENT_HOME_PATH_ENV_KEYS: [&str; 11] = [
    "CLAUDE_CONFIG_DIR",
    "CLAUDE_CODE_EXECUTABLE",
    "CLAUDE_CODE_HOST_CREDS_FILE",
    "CODEX_HOME",
    "GROK_HOME",
    "GROK_CONFIG",
    "KIMI_CODE_HOME",
    "PI_CODING_AGENT_DIR",
    "MINIMAX_DATA_DIR",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
];

const CLAUDE_AUTH_ROUTING_KEYS: &[&str] = &[
    // Profile / configuration directory override
    "CLAUDE_CONFIG_DIR",
    "CLAUDE_SECURESTORAGE_CONFIG_DIR",
    // OAuth / token / descriptor credentials
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
    "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
    "CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR",
    "CLAUDE_CODE_CUSTOM_OAUTH_URL",
    "CLAUDE_CODE_OAUTH_CLIENT_ID",
    "CLAUDE_CODE_SESSION_ACCESS_TOKEN",
    "CLAUDE_CODE_HOST_AUTH_ENV_VAR",
    "CLAUDE_CODE_HOST_CREDS_FILE",
    // Direct Anthropic API auth
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_CUSTOM_HEADERS",
    // Endpoint overrides
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_BEDROCK_BASE_URL",
    "ANTHROPIC_VERTEX_BASE_URL",
    "ANTHROPIC_FOUNDRY_BASE_URL",
    "ANTHROPIC_FOUNDRY_RESOURCE",
    "ANTHROPIC_FOUNDRY_API_KEY",
    // Provider switches
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    // Provider auth bypass
    "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
    "CLAUDE_CODE_SKIP_VERTEX_AUTH",
    "CLAUDE_CODE_SKIP_FOUNDRY_AUTH",
    // Provider-specific auth/region
    "AWS_BEARER_TOKEN_BEDROCK",
    "ANTHROPIC_VERTEX_PROJECT_ID",
    "CLOUD_ML_REGION",
    // Model selectors
    "ANTHROPIC_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "ANTHROPIC_SMALL_FAST_MODEL",
    "CLAUDE_CODE_SUBAGENT_MODEL",
    "ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION",
];

const CLAUDE_EXPLICIT_INTENT_TRIGGERS: &[&str] = &[
    "CLAUDE_CONFIG_DIR",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_BEDROCK_BASE_URL",
    "ANTHROPIC_VERTEX_BASE_URL",
    "ANTHROPIC_FOUNDRY_BASE_URL",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
];

const DEFAULT_ACP_PATH_RELATIVE_DIRS: [&str; 3] = [".local/bin", "bin", ".claude/local"];
const KIMI_CODE_ACP_PATH_RELATIVE_DIR: &str = ".kimi-code/bin";

pub type DshNodeResolver<'a> = &'a (
        dyn Fn(&BTreeMap<String, String>, Option<&Path>) -> Result<String, AcpFailure> + Send + Sync
    );

pub struct EnvPipelineInput<'a> {
    pub cli_type: &'a str,
    pub agent_type: &'a str,
    pub command: &'a Path,
    pub cwd: Option<&'a Path>,
    pub data_dir: &'a Path,
    pub host_env: &'a BTreeMap<String, String>,
    pub user_explicit_env: &'a BTreeMap<String, String>,
    pub login_shell_env: Option<&'a BTreeMap<String, String>>,
    pub launch_env: &'a BTreeMap<String, String>,
    pub gh_shim_session_bin_root: Option<&'a Path>,
    pub dsh_node_resolver: Option<DshNodeResolver<'a>>,
}

pub fn path_delimiter() -> char {
    if cfg!(windows) { ';' } else { ':' }
}

pub fn infer_home_dir(env: &BTreeMap<String, String>) -> Option<PathBuf> {
    env.get("HOME")
        .or_else(|| env.get("USERPROFILE"))
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}

pub fn expand_home_path(value: &str, home_dir: Option<&Path>) -> String {
    let Some(home) = home_dir else {
        return value.to_string();
    };
    if value == "~" || value == "$HOME" || value == "${HOME}" {
        return home.to_string_lossy().into_owned();
    }
    for prefix in ["~/", "~\\", "$HOME/", "$HOME\\", "${HOME}/", "${HOME}\\"] {
        if let Some(rest) = value.strip_prefix(prefix) {
            return home.join(rest).to_string_lossy().into_owned();
        }
    }
    value.to_string()
}

fn normalize_lexical_path(path: &Path) -> PathBuf {
    let mut stack: Vec<Component<'_>> = Vec::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(stack.last(), Some(Component::Normal(_))) {
                    stack.pop();
                } else if !matches!(stack.last(), Some(Component::RootDir)) {
                    stack.push(comp);
                }
            }
            other => stack.push(other),
        }
    }
    if stack.is_empty() {
        PathBuf::from(".")
    } else {
        stack.iter().collect()
    }
}

fn resolve_path_string(raw: &str, cwd: Option<&Path>) -> String {
    let p = Path::new(raw);
    let joined = if p.is_absolute() {
        p.to_path_buf()
    } else if let Some(base) = cwd {
        base.join(p)
    } else {
        p.to_path_buf()
    };
    normalize_lexical_path(&joined)
        .to_string_lossy()
        .into_owned()
}

fn path_env_key(env: &BTreeMap<String, String>) -> String {
    if !cfg!(windows) {
        return "PATH".to_string();
    }
    env.keys()
        .find(|k| k.eq_ignore_ascii_case("path"))
        .cloned()
        .unwrap_or_else(|| "Path".to_string())
}

pub(crate) fn is_bare_command(command: &str) -> bool {
    !command.is_empty()
        && !command.contains('\0')
        && !command.contains('/')
        && !command.contains('\\')
}

/// Resolves a bare command through absolute PATH entries only, matching the TS host.
pub(crate) fn resolve_command_from_path(
    command: &str,
    path_override: Option<&str>,
) -> Option<PathBuf> {
    if !is_bare_command(command) {
        return None;
    }
    let path_value = path_override?;
    for entry in std::env::split_paths(path_value) {
        if entry.as_os_str().is_empty() || !entry.is_absolute() {
            continue;
        }
        let candidate = entry.join(command);
        if is_executable_file(&candidate) {
            return Some(candidate);
        }
    }
    None
}

#[cfg(unix)]
fn is_executable_file(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path)
        .is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
}

#[cfg(not(unix))]
fn is_executable_file(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|meta| meta.is_file())
}

pub(super) fn has_user_cli(env: &BTreeMap<String, String>, command: &str) -> bool {
    let executable = format!("{command}{}", std::env::consts::EXE_SUFFIX);
    resolve_command_from_path(&executable, env.get(&path_env_key(env)).map(String::as_str))
        .is_some()
}

fn normalize_path_entry(entry: &str) -> String {
    let trimmed = entry.trim();
    if trimmed.len() > 1 {
        trimmed.trim_end_matches(['/', '\\']).to_string()
    } else {
        trimmed.to_string()
    }
}

fn leading_gh_shim_dir(parts: &[String], shim_root: Option<&Path>) -> Option<String> {
    let root = shim_root?;
    let first = parts.first()?;
    let first_norm = normalize_path_entry(first);
    let parent = Path::new(&first_norm).parent()?;
    let norm_parent = normalize_path_entry(&parent.to_string_lossy());
    let norm_root = normalize_path_entry(&root.to_string_lossy());
    if norm_parent == norm_root {
        Some(first.clone())
    } else {
        None
    }
}

fn with_leading_entry(parts: Vec<String>, leading: Option<String>) -> Vec<String> {
    let Some(lead) = leading else {
        return parts;
    };
    let norm_lead = normalize_path_entry(&lead);
    let mut out = Vec::with_capacity(parts.len() + 1);
    out.push(lead);
    for part in parts {
        if normalize_path_entry(&part) != norm_lead {
            out.push(part);
        }
    }
    out
}

fn split_path_var(raw: Option<&String>) -> Vec<String> {
    let delim = path_delimiter();
    raw.map(|v| {
        v.split(delim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .collect()
    })
    .unwrap_or_default()
}

pub fn without_electron_bootstrap_credentials(env: &mut BTreeMap<String, String>) {
    env.remove(ELECTRON_SESSION_TOKEN_ENV);
    env.remove(ELECTRON_SESSION_USER_ID_ENV);
}

pub fn normalize_agent_process_env(
    env: &mut BTreeMap<String, String>,
    home_dir: Option<&Path>,
    cwd: Option<&Path>,
) {
    let inferred = infer_home_dir(env);
    let effective_home = home_dir.or(inferred.as_deref());
    for key in AGENT_HOME_PATH_ENV_KEYS {
        let Some(raw) = env.get(key).cloned() else {
            continue;
        };
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            if key == "CLAUDE_CONFIG_DIR" {
                env.remove(key);
            }
            continue;
        }
        let expanded = expand_home_path(trimmed, effective_home);
        let normalized = if key == "CLAUDE_CONFIG_DIR" {
            resolve_path_string(&expanded, cwd.or(effective_home))
        } else {
            expanded
        };
        if normalized != raw {
            env.insert(key.to_string(), normalized);
        }
    }
}

pub fn should_scrub_claude_auth_env(cli_type: &str, agent_type: &str) -> bool {
    (cli_type == "builtin" && agent_type == "claude")
        || (cli_type == "registry" && agent_type == "claude-p")
}

pub fn scrub_inherited_claude_auth_env(
    env: &mut BTreeMap<String, String>,
    user_explicit_env: &BTreeMap<String, String>,
) {
    let has_explicit_intent = CLAUDE_EXPLICIT_INTENT_TRIGGERS
        .iter()
        .any(|key| user_explicit_env.contains_key(*key));
    if !has_explicit_intent {
        return;
    }
    for &key in CLAUDE_AUTH_ROUTING_KEYS {
        if !user_explicit_env.contains_key(key) {
            env.remove(key);
        }
    }
}

/// Scrubs inherited auth/loader environment variables when a managed account profile
/// home (`CLAUDE_CONFIG_DIR`, `GROK_HOME`, `MINIMAX_DATA_DIR`) is explicitly provided
/// on a builtin provider, matching TS `buildProfileEnvironment` + `restoreVerifiedRuntimeEnv`.
pub fn scrub_managed_profile_env(
    cli_type: &str,
    agent_type: &str,
    env: &mut BTreeMap<String, String>,
    user_explicit_env: &BTreeMap<String, String>,
) {
    if cli_type != "builtin" {
        return;
    }
    let strip_common = |k: &str| {
        let upper = k.to_ascii_uppercase();
        upper.starts_with("DYLD_")
            || upper == "NODE_OPTIONS"
            || upper == "LD_PRELOAD"
            || upper == "LD_LIBRARY_PATH"
    };
    match agent_type {
        "claude" if user_explicit_env.contains_key("CLAUDE_CONFIG_DIR") => {
            let saved_exec = env
                .get("CLAUDE_CODE_EXECUTABLE")
                .filter(|s| !s.trim().is_empty())
                .cloned();
            env.retain(|k, _| {
                if user_explicit_env.contains_key(k) {
                    return true;
                }
                let upper = k.to_ascii_uppercase();
                !strip_common(k)
                    && !upper.starts_with("CLAUDE_")
                    && !upper.starts_with("ANTHROPIC_")
                    && upper != "AWS_BEARER_TOKEN_BEDROCK"
                    && upper != "CLOUD_ML_REGION"
            });
            if let Some(exec) = saved_exec {
                env.insert("CLAUDE_CODE_EXECUTABLE".to_string(), exec);
            }
        }
        "grok" if user_explicit_env.contains_key("GROK_HOME") => {
            let saved_path = env
                .get("GROK_PATH")
                .filter(|s| !s.trim().is_empty())
                .cloned();
            let saved_updater = env
                .get("GROK_DISABLE_AUTOUPDATER")
                .filter(|s| !s.trim().is_empty())
                .cloned();
            env.retain(|k, _| {
                if user_explicit_env.contains_key(k) {
                    return true;
                }
                let upper = k.to_ascii_uppercase();
                !strip_common(k) && !upper.starts_with("GROK_") && !upper.starts_with("XAI_")
            });
            if let Some(p) = saved_path {
                env.insert("GROK_PATH".to_string(), p);
            }
            if let Some(u) = saved_updater {
                env.insert("GROK_DISABLE_AUTOUPDATER".to_string(), u);
            }
        }
        "minimax" if user_explicit_env.contains_key("MINIMAX_DATA_DIR") => {
            let mut saved_locators = Vec::new();
            for key in [
                "MINIMAX_CODE_PATH",
                "MCODE_PATH",
                "MINIMAX_CODE_NODE_PATH",
                "MCODE_INSTALL_DIR",
            ] {
                if let Some(v) = env.get(key).filter(|s| {
                    !s.trim().is_empty()
                        && *s != lody_ports::AGENT_ACCOUNT_PROFILE_LEGACY_LAUNCH_GUARD
                }) {
                    saved_locators.push((key, v.clone()));
                }
            }
            env.retain(|k, _| {
                if user_explicit_env.contains_key(k) {
                    return true;
                }
                let upper = k.to_ascii_uppercase();
                !strip_common(k) && !upper.starts_with("MINIMAX_") && !upper.starts_with("MCODE_")
            });
            for (k, v) in saved_locators {
                env.insert(k.to_string(), v);
            }
        }
        "codex"
            if user_explicit_env.contains_key("CODEX_HOME")
                && user_explicit_env.contains_key("LODY_CODEX_PROFILE_CONFIG") =>
        {
            let saved_path = env
                .get("CODEX_PATH")
                .filter(|s| !s.trim().is_empty())
                .cloned();
            env.retain(|k, _| {
                if user_explicit_env.contains_key(k) {
                    return true;
                }
                let upper = k.to_ascii_uppercase();
                !strip_common(k)
                    && !upper.starts_with("CODEX_")
                    && !upper.starts_with("OPENAI_")
                    && !upper.starts_with("LODY_CODEX_")
                    && upper != "MODEL_PROVIDER"
                    && upper != "DEFAULT_AUTH_REQUEST"
            });
            if let Some(p) = saved_path {
                env.insert("CODEX_PATH".to_string(), p);
            }
        }
        _ => {}
    }
}

pub fn merge_login_shell_env(
    base: &BTreeMap<String, String>,
    shell_env: Option<&BTreeMap<String, String>>,
    home_dir: Option<&Path>,
    cwd: Option<&Path>,
    gh_shim_session_bin_root: Option<&Path>,
) -> BTreeMap<String, String> {
    let Some(shell) = shell_env.filter(|m| !m.is_empty()) else {
        let mut out = base.clone();
        normalize_agent_process_env(&mut out, home_dir, cwd);
        return out;
    };

    let mut merged = shell.clone();
    for (k, v) in base {
        merged.insert(k.clone(), v.clone());
    }

    let base_path_key = path_env_key(base);
    let shell_path_key = path_env_key(shell);
    let shell_parts = split_path_var(shell.get(&shell_path_key));
    let base_parts = split_path_var(base.get(&base_path_key));

    let mut seen = BTreeSet::new();
    let mut ordered = Vec::new();
    for entry in shell_parts.iter().chain(base_parts.iter()) {
        let norm = normalize_path_entry(entry);
        if seen.insert(norm) {
            ordered.push(entry.clone());
        }
    }

    if !ordered.is_empty() {
        let final_parts = with_leading_entry(
            ordered,
            leading_gh_shim_dir(&base_parts, gh_shim_session_bin_root),
        );
        let delim = path_delimiter().to_string();
        merged.insert(base_path_key, final_parts.join(&delim));
    }

    normalize_agent_process_env(&mut merged, home_dir, cwd);
    merged
}

pub fn default_acp_path_entries(home_dir: &Path, agent_type: &str) -> Vec<String> {
    let mut dirs = Vec::with_capacity(4);
    if agent_type == "kimi" || agent_type == "kimi-code" {
        dirs.push(
            home_dir
                .join(KIMI_CODE_ACP_PATH_RELATIVE_DIR)
                .to_string_lossy()
                .into_owned(),
        );
    }
    for rel in DEFAULT_ACP_PATH_RELATIVE_DIRS {
        dirs.push(home_dir.join(rel).to_string_lossy().into_owned());
    }
    dirs
}

pub fn with_default_acp_path_entries(
    env: &mut BTreeMap<String, String>,
    agent_type: &str,
    home_dir: Option<&Path>,
    cwd: Option<&Path>,
    gh_shim_session_bin_root: Option<&Path>,
) {
    normalize_agent_process_env(env, home_dir, cwd);
    let inferred = infer_home_dir(env);
    let Some(home) = home_dir.or(inferred.as_deref()) else {
        return;
    };
    let defaults = default_acp_path_entries(home, agent_type);
    if defaults.is_empty() {
        return;
    }

    let path_key = path_env_key(env);
    let current_parts = split_path_var(env.get(&path_key));
    let default_set: BTreeSet<String> = defaults.iter().map(|d| normalize_path_entry(d)).collect();
    let mut combined = defaults;
    for part in &current_parts {
        if !default_set.contains(&normalize_path_entry(part)) {
            combined.push(part.clone());
        }
    }
    let final_parts = with_leading_entry(
        combined,
        leading_gh_shim_dir(&current_parts, gh_shim_session_bin_root),
    );
    let delim = path_delimiter().to_string();
    env.insert(path_key, final_parts.join(&delim));
}

pub fn merge_loopback_no_proxy(upper: Option<&str>, lower: Option<&str>) -> String {
    let mut entries = Vec::new();
    let mut seen = BTreeSet::new();
    for raw in [upper, lower].into_iter().flatten() {
        for part in raw.split(',') {
            let entry = part.trim();
            if entry.is_empty() {
                continue;
            }
            if entry == "*" {
                return "*".to_string();
            }
            let lower_key = entry.to_ascii_lowercase();
            if seen.insert(lower_key) {
                entries.push(entry.to_string());
            }
        }
    }
    for host in LOOPBACK_NO_PROXY_HOSTS {
        if seen.insert(host.to_string()) {
            entries.push(host.to_string());
        }
    }
    entries.join(",")
}

pub fn with_loopback_no_proxy(env: &mut BTreeMap<String, String>) {
    let merged = merge_loopback_no_proxy(
        env.get("NO_PROXY").map(String::as_str),
        env.get("no_proxy").map(String::as_str),
    );
    env.insert("NO_PROXY".to_string(), merged.clone());
    env.insert("no_proxy".to_string(), merged);
}

fn prepare_codex_home_env(
    cli_type: &str,
    agent_type: &str,
    cwd: Option<&Path>,
    env: &mut BTreeMap<String, String>,
) -> bool {
    let is_builtin_codex = cli_type == "builtin" && agent_type == "codex";
    let is_title_agent = is_builtin_codex && env.get("LODY_TITLE_AGENT").is_some_and(|v| v == "1");
    let use_workdir_home = is_builtin_codex
        && !env.contains_key("CODEX_HOME")
        && (env.get("LODY_E2E").is_some_and(|v| v == "1") || is_title_agent);
    if use_workdir_home && let Some(dir) = cwd {
        env.insert(
            "CODEX_HOME".to_string(),
            dir.join(".codex").to_string_lossy().into_owned(),
        );
    }
    is_title_agent
}

fn with_title_agent_codex_config(env: &mut BTreeMap<String, String>) -> Result<(), AcpFailure> {
    let mut obj = match env.get("CODEX_CONFIG") {
        Some(raw) if !raw.trim().is_empty() => serde_json::from_str::<Map<String, Value>>(raw)
            .map_err(|e| AcpFailure::LaunchConfig {
                agent_type: "codex".to_string(),
                detail: format!("invalid CODEX_CONFIG JSON for title agent: {e}"),
            })?,
        _ => Map::new(),
    };
    obj.insert("project_doc_max_bytes".to_string(), json!(0));
    obj.insert("include_environment_context".to_string(), json!(false));
    obj.insert(
        "skills".to_string(),
        json!({
            "include_instructions": false,
            "bundled": { "enabled": false }
        }),
    );
    let encoded = serde_json::to_string(&obj).map_err(|e| AcpFailure::LaunchConfig {
        agent_type: "codex".to_string(),
        detail: format!("failed to encode CODEX_CONFIG: {e}"),
    })?;
    env.insert("CODEX_CONFIG".to_string(), encoded);
    Ok(())
}

/// Applies the 9-step ACP child environment pipeline matching TS `startLocalAcpProtocol`.
pub fn apply_env_pipeline(
    input: &EnvPipelineInput<'_>,
) -> Result<BTreeMap<String, String>, AcpFailure> {
    // Step 1: Merge host + user explicit env and strip Electron bootstrap credentials.
    let mut base_env = input.host_env.clone();
    for (k, v) in input.user_explicit_env {
        base_env.insert(k.clone(), v.clone());
    }
    without_electron_bootstrap_credentials(&mut base_env);

    // Step 2: Prepare Codex E2E / title-agent CODEX_HOME if applicable.
    let is_title_agent_codex =
        prepare_codex_home_env(input.cli_type, input.agent_type, input.cwd, &mut base_env);

    let home_dir = infer_home_dir(&base_env);

    // Step 3: Merge login-shell env (base wins for non-PATH; shell PATH first) and normalize home paths.
    let mut env = merge_login_shell_env(
        &base_env,
        input.login_shell_env,
        home_dir.as_deref(),
        input.cwd,
        input.gh_shim_session_bin_root,
    );

    // Step 4: Scrub conflicting inherited Claude auth/routing/model vars and managed profile auth/loader vars.
    if should_scrub_claude_auth_env(input.cli_type, input.agent_type)
        && !input.user_explicit_env.is_empty()
    {
        scrub_inherited_claude_auth_env(&mut env, input.user_explicit_env);
    }
    if !input.user_explicit_env.is_empty() {
        scrub_managed_profile_env(
            input.cli_type,
            input.agent_type,
            &mut env,
            input.user_explicit_env,
        );
    }

    // Step 5: Overlay launch-resolved env (launch wins).
    for (k, v) in input.launch_env {
        env.insert(k.clone(), v.clone());
    }

    // Step 6: Prepend default ACP PATH entries (including ~/.kimi-code/bin for kimi) and re-normalize paths.
    with_default_acp_path_entries(
        &mut env,
        input.agent_type,
        home_dir.as_deref(),
        input.cwd,
        input.gh_shim_session_bin_root,
    );

    // Step 7: Force Lody-owned npm cache for npx commands and strip Electron bootstrap credentials again.
    npx::with_lody_npm_cache_for_npx(input.command, &mut env, input.data_dir);
    without_electron_bootstrap_credentials(&mut env);

    // Step 8: Guarantee loopback NO_PROXY / no_proxy on outermost layer.
    with_loopback_no_proxy(&mut env);

    // Step 9: Resolve DeepSeek system Node if DSH args are present, drop ELECTRON_RUN_AS_NODE, and apply title config.
    if env.contains_key(deepseek::DSH_NODE_ARGS_ENV)
        && !env.contains_key(deepseek::DSH_NODE_EXECUTABLE_ENV)
    {
        if let Some(resolver) = input.dsh_node_resolver {
            let node_exe = resolver(&env, input.cwd)?;
            env.insert(deepseek::DSH_NODE_EXECUTABLE_ENV.to_string(), node_exe);
        } else {
            let path_key = path_env_key(&env);
            if env.get(&path_key).is_some_and(|p| !p.trim().is_empty()) {
                let node_exe = deepseek::resolve_and_probe_system_node(&env, input.cwd)?;
                env.insert(deepseek::DSH_NODE_EXECUTABLE_ENV.to_string(), node_exe);
            }
        }
    }
    env.remove(ELECTRON_RUN_AS_NODE_ENV);
    if is_title_agent_codex {
        with_title_agent_codex_config(&mut env)?;
    }

    Ok(env)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_oauth_token_triggers_scrub_of_all_inherited_claude_auth_keys() {
        let mut env = BTreeMap::from([
            ("PATH".to_string(), "/usr/bin".to_string()),
            (
                "CLAUDE_CODE_OAUTH_TOKEN".to_string(),
                "tok-user".to_string(),
            ),
            (
                "CLAUDE_SECURESTORAGE_CONFIG_DIR".to_string(),
                "/host/sec".to_string(),
            ),
            (
                "CLAUDE_CODE_OAUTH_REFRESH_TOKEN".to_string(),
                "ref-host".to_string(),
            ),
            (
                "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR".to_string(),
                "3".to_string(),
            ),
            (
                "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR".to_string(),
                "4".to_string(),
            ),
            (
                "CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR".to_string(),
                "5".to_string(),
            ),
            (
                "CLAUDE_CODE_CUSTOM_OAUTH_URL".to_string(),
                "https://host.example".to_string(),
            ),
            (
                "CLAUDE_CODE_OAUTH_CLIENT_ID".to_string(),
                "cid-host".to_string(),
            ),
            (
                "CLAUDE_CODE_SESSION_ACCESS_TOKEN".to_string(),
                "sat-host".to_string(),
            ),
            (
                "CLAUDE_CODE_HOST_AUTH_ENV_VAR".to_string(),
                "HOST_VAR".to_string(),
            ),
            (
                "CLAUDE_CODE_HOST_CREDS_FILE".to_string(),
                "/host/creds".to_string(),
            ),
            ("ANTHROPIC_API_KEY".to_string(), "sk-host".to_string()),
            ("ANTHROPIC_MODEL".to_string(), "claude-host".to_string()),
        ]);
        let explicit = BTreeMap::from([(
            "CLAUDE_CODE_OAUTH_TOKEN".to_string(),
            "tok-user".to_string(),
        )]);
        scrub_inherited_claude_auth_env(&mut env, &explicit);
        assert_eq!(
            env.get("CLAUDE_CODE_OAUTH_TOKEN").map(String::as_str),
            Some("tok-user")
        );
        assert_eq!(env.get("PATH").map(String::as_str), Some("/usr/bin"));
        for removed in [
            "CLAUDE_SECURESTORAGE_CONFIG_DIR",
            "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
            "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
            "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
            "CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR",
            "CLAUDE_CODE_CUSTOM_OAUTH_URL",
            "CLAUDE_CODE_OAUTH_CLIENT_ID",
            "CLAUDE_CODE_SESSION_ACCESS_TOKEN",
            "CLAUDE_CODE_HOST_AUTH_ENV_VAR",
            "CLAUDE_CODE_HOST_CREDS_FILE",
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_MODEL",
        ] {
            assert!(
                !env.contains_key(removed),
                "{removed} must be scrubbed when CLAUDE_CODE_OAUTH_TOKEN is explicitly set"
            );
        }
    }
}
