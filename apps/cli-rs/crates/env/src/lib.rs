#![forbid(unsafe_code)]
#![allow(clippy::disallowed_methods)]

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

pub mod loopback_peer_uid;

pub mod keys {
    pub const HOME: &str = "HOME";
    pub const USERPROFILE: &str = "USERPROFILE";
    pub const USER: &str = "USER";
    pub const USERNAME: &str = "USERNAME";
    pub const XDG_RUNTIME_DIR: &str = "XDG_RUNTIME_DIR";
    pub const XDG_STATE_HOME: &str = "XDG_STATE_HOME";
    pub const LOCALAPPDATA: &str = "LOCALAPPDATA";
    pub const SHELL: &str = "SHELL";
    pub const COMSPEC: &str = "ComSpec";
    pub const COLORTERM: &str = "COLORTERM";
    pub const TERM: &str = "TERM";
    pub const FORCE_COLOR: &str = "FORCE_COLOR";
    pub const NO_COLOR: &str = "NO_COLOR";
    pub const ELECTRON_RUN_AS_NODE: &str = "ELECTRON_RUN_AS_NODE";
    pub const LODY_DATA_DIR: &str = "LODY_DATA_DIR";
    pub const LODY_LOCKS_DIR: &str = "LODY_LOCKS_DIR";
    pub const LODY_HOST_LEASE_INSTANCE_ID: &str = "LODY_HOST_LEASE_INSTANCE_ID";
    pub const LODY_HOST_LEASE_PID: &str = "LODY_HOST_LEASE_PID";
    pub const LODY_E2E: &str = "LODY_E2E";
    pub const LODY_E2E_LOCAL_CLI_HOST_PORT: &str = "LODY_E2E_LOCAL_CLI_HOST_PORT";
    pub const LODY_E2E_LOCAL_CLI_HOST_PIPE: &str = "LODY_E2E_LOCAL_CLI_HOST_PIPE";
    pub const LODY_E2E_GITHUB_API_URL: &str = "LODY_E2E_GITHUB_API_URL";
    pub const LODY_PLATFORM: &str = "LODY_PLATFORM";
    pub const LODY_RUNTIME_BASE_URL: &str = "LODY_RUNTIME_BASE_URL";
    pub const LODY_LOG_LEVEL: &str = "LODY_LOG_LEVEL";
    pub const LODY_LOG_TRACE: &str = "LODY_LOG_TRACE";
    pub const LODY_TRACE_EVENTS_PATH: &str = "LODY_TRACE_EVENTS_PATH";
    pub const LODY_SESSION_ID: &str = "LODY_SESSION_ID";
    pub const LODY_WORKSPACE_SESSION_ID: &str = "LODY_WORKSPACE_SESSION_ID";
    pub const LODY_PARENT_SESSION_ID: &str = "LODY_PARENT_SESSION_ID";
    pub const LODY_OPENED_BY_SESSION_ID: &str = "LODY_OPENED_BY_SESSION_ID";
    pub const LODY_AGENT_ROLE_ID: &str = "LODY_AGENT_ROLE_ID";
    pub const LODY_AUTH_URL: &str = "LODY_AUTH_URL";
    pub const LODY_ELECTRON_SESSION_TOKEN: &str = "LODY_ELECTRON_SESSION_TOKEN";
    pub const LODY_AUTH_SITE_URL: &str = "LODY_AUTH_SITE_URL";
    pub const LODY_SERVER_URL: &str = "LODY_SERVER_URL";
    pub const LODY_LORO_STREAMS_BASE_URL: &str = "LODY_LORO_STREAMS_BASE_URL";
    pub const LODY_DESKTOP_SELFHOST_ORIGIN: &str = "LODY_DESKTOP_SELFHOST_ORIGIN";
    pub const LODY_CA_BUNDLE: &str = "LODY_CA_BUNDLE";
    pub const NODE_EXTRA_CA_CERTS: &str = "NODE_EXTRA_CA_CERTS";
    pub const SSL_CERT_FILE: &str = "SSL_CERT_FILE";
    pub const LODY_E2E_CA_CERT: &str = "LODY_E2E_CA_CERT";
    pub const LODY_CODE_COLLAB_V3_STREAMS_SAVE: &str = "LODY_CODE_COLLAB_V3_STREAMS_SAVE";
    pub const LODY_CODE_COLLAB_V3_STREAMS_READ: &str = "LODY_CODE_COLLAB_V3_STREAMS_READ";
    pub const LODY_LORO_STREAMS_WS_ENABLED: &str = "LODY_LORO_STREAMS_WS_ENABLED";
    pub const LODY_LORO_WASM_MAX_HEAP_MB: &str = "LODY_LORO_WASM_MAX_HEAP_MB";
    pub const LODY_MCP_HTTP_DISABLED: &str = "LODY_MCP_HTTP_DISABLED";
    pub const LODY_MCP_SOCKET_PATH: &str = "LODY_MCP_SOCKET_PATH";
    pub const LODY_MCP_SESSION_ID: &str = "LODY_MCP_SESSION_ID";
    pub const LODY_MCP_WORKSPACE_ID: &str = "LODY_MCP_WORKSPACE_ID";
    pub const LODY_MCP_MACHINE_ID: &str = "LODY_MCP_MACHINE_ID";
    pub const LODY_MCP_WORKDIR: &str = "LODY_MCP_WORKDIR";
    pub const LODY_MAX_CONCURRENT_ACP_SESSION_STARTS: &str =
        "LODY_MAX_CONCURRENT_ACP_SESSION_STARTS";
    pub const HTTPS_PROXY: &str = "HTTPS_PROXY";
    pub const HTTPS_PROXY_LOWER: &str = "https_proxy";
    pub const HTTP_PROXY: &str = "HTTP_PROXY";
    pub const HTTP_PROXY_LOWER: &str = "http_proxy";
    pub const ALL_PROXY: &str = "ALL_PROXY";
    pub const ALL_PROXY_LOWER: &str = "all_proxy";
    pub const NO_PROXY: &str = "NO_PROXY";
    pub const NO_PROXY_LOWER: &str = "no_proxy";
    pub const LODY_CONFORMANCE_BIN: &str = "LODY_CONFORMANCE_BIN";
    pub const LODY_CONFORMANCE_BASELINE_BIN: &str = "LODY_CONFORMANCE_BASELINE_BIN";
    pub const LODY_CONFORMANCE_CANDIDATE_BIN: &str = "LODY_CONFORMANCE_CANDIDATE_BIN";
    pub const LODY_APP_SERVER_HOST_SECRET: &str = "LODY_APP_SERVER_HOST_SECRET";
    pub const LODY_APP_SERVER_RUNNER_TOKEN: &str = "LODY_APP_SERVER_RUNNER_TOKEN";
    pub const LODY_APP_SERVER_SOCKET: &str = "LODY_APP_SERVER_SOCKET";
    pub const LODY_TEST_PERMISSION_TIMEOUT_MS: &str = "LODY_TEST_PERMISSION_TIMEOUT_MS";
    pub const SORBET_DATA_DIR: &str = "SORBET_DATA_DIR";
    pub const LODY_E2EE_DEV_CUSTODY: &str = "LODY_E2EE_DEV_CUSTODY";
    pub const LODY_E2EE_OFFER: &str = "LODY_E2EE_OFFER";
    pub const LODY_E2EE_PRE_HEALTH_BARRIER_FILE: &str = "LODY_E2EE_PRE_HEALTH_BARRIER_FILE";
    pub const LODY_MACHINE_HOST_TYPE: &str = "LODY_MACHINE_HOST_TYPE";
    pub const LODY_SCHEDULES_DISABLED: &str = "LODY_SCHEDULES_DISABLED";
    pub const LODY_PLUGIN_SAFE_MODE: &str = "LODY_PLUGIN_SAFE_MODE";
    pub const LODY_E2EE_WIPING_BARRIER_FILE: &str = "LODY_E2EE_WIPING_BARRIER_FILE";
    pub const LODY_TONBO_HOLD_SOCKET: &str = "LODY_TONBO_HOLD_SOCKET";
    pub const LODY_TONBO_HOLD_TTL_SECONDS: &str = "LODY_TONBO_HOLD_TTL_SECONDS";
    pub const LODY_TONBO_HOLD_IDLE_MS: &str = "LODY_TONBO_HOLD_IDLE_MS";
    pub const LODY_SESSION_GC_ENABLED: &str = "LODY_SESSION_GC_ENABLED";
    pub const LODY_SESSION_GC_IDLE_TIMEOUT_MS: &str = "LODY_SESSION_GC_IDLE_TIMEOUT_MS";
    pub const LODY_SESSION_GC_SWEEP_INTERVAL_MS: &str = "LODY_SESSION_GC_SWEEP_INTERVAL_MS";
    pub const LODY_SESSION_GC_NATIVE_BACKGROUND_MAX_IDLE_MS: &str =
        "LODY_SESSION_GC_NATIVE_BACKGROUND_MAX_IDLE_MS";
    pub const LODY_SESSION_GC_ACTIVE_CHILD_MAX_IDLE_MS: &str =
        "LODY_SESSION_GC_ACTIVE_CHILD_MAX_IDLE_MS";
    pub const LODY_SESSION_GC_MEMORY_THRESHOLD_BYTES: &str =
        "LODY_SESSION_GC_MEMORY_THRESHOLD_BYTES";
    pub const LODY_SESSION_GC_MAX_EVICTIONS_PER_CALL: &str =
        "LODY_SESSION_GC_MAX_EVICTIONS_PER_CALL";
    pub const LODY_SESSION_GC_PRESSURE_RECHECK_ATTEMPTS: &str =
        "LODY_SESSION_GC_PRESSURE_RECHECK_ATTEMPTS";
    pub const LODY_SESSION_GC_PRESSURE_RECHECK_DELAY_MS: &str =
        "LODY_SESSION_GC_PRESSURE_RECHECK_DELAY_MS";
    pub const GH_TOKEN: &str = "GH_TOKEN";
    pub const GITHUB_TOKEN: &str = "GITHUB_TOKEN";
    pub const GLAB_CONFIG_DIR: &str = "GLAB_CONFIG_DIR";
    pub const XDG_CONFIG_HOME: &str = "XDG_CONFIG_HOME";
    pub const APPDATA: &str = "APPDATA";
    pub const GITLAB_HOST: &str = "GITLAB_HOST";
    pub const GITLAB_API_HOST: &str = "GITLAB_API_HOST";
    pub const GITLAB_TOKEN: &str = "GITLAB_TOKEN";
    pub const GITLAB_ACCESS_TOKEN: &str = "GITLAB_ACCESS_TOKEN";
    pub const OAUTH_TOKEN: &str = "OAUTH_TOKEN";
    pub const GL_TOKEN: &str = "GL_TOKEN";
    pub const NODEJS_ORG_MIRROR: &str = "NODEJS_ORG_MIRROR";
    pub const NVM_NODEJS_ORG_MIRROR: &str = "NVM_NODEJS_ORG_MIRROR";
    pub const NMEM_AGENT_ID: &str = "NMEM_AGENT_ID";
    pub const GIT_AUTHOR_NAME: &str = "GIT_AUTHOR_NAME";
    pub const GIT_AUTHOR_EMAIL: &str = "GIT_AUTHOR_EMAIL";
    pub const GIT_COMMITTER_NAME: &str = "GIT_COMMITTER_NAME";
    pub const GIT_COMMITTER_EMAIL: &str = "GIT_COMMITTER_EMAIL";
    pub const GIT_CONFIG_GLOBAL: &str = "GIT_CONFIG_GLOBAL";
    pub const GIT_EXEC_PATH: &str = "GIT_EXEC_PATH";
    pub const PATH: &str = "PATH";
    pub const BASH_ENV: &str = "BASH_ENV";
    pub const ZDOTDIR: &str = "ZDOTDIR";
    pub const GH_ENTERPRISE_TOKEN: &str = "GH_ENTERPRISE_TOKEN";
    pub const GITHUB_ENTERPRISE_TOKEN: &str = "GITHUB_ENTERPRISE_TOKEN";
    pub const LODY_MANAGED_GH_TOKEN_SHA256: &str = "LODY_MANAGED_GH_TOKEN_SHA256";
    pub const LODY_GITHUB_REPO_FULL_NAME: &str = "LODY_GITHUB_REPO_FULL_NAME";
    pub const LODY_GIT_LOCAL_CONFIG: &str = "LODY_GIT_LOCAL_CONFIG";
    pub const LODY_GIT_CRED_BROKER_URL: &str = "LODY_GIT_CRED_BROKER_URL";
    pub const LODY_GIT_CRED_BROKER_TOKEN: &str = "LODY_GIT_CRED_BROKER_TOKEN";
    pub const LODY_GIT_CRED_BROKER_STATE_FILE: &str = "LODY_GIT_CRED_BROKER_STATE_FILE";
    pub const LODY_GIT_CRED_CONTEXT_TOKEN: &str = "LODY_GIT_CRED_CONTEXT_TOKEN";
    pub const LODY_GIT_CRED_CONTEXT_FILE: &str = "LODY_GIT_CRED_CONTEXT_FILE";
}

pub const DEFAULT_TONBO_HOLD_SOCKET: &str = "/run/tonbo-hold.sock";
pub const DEFAULT_TONBO_HOLD_TTL_SECONDS: u64 = 600;
pub const MIN_TONBO_HOLD_TTL_SECONDS: u64 = 60;
pub const MAX_TONBO_HOLD_TTL_SECONDS: u64 = 3_600;
pub const DEFAULT_TONBO_HOLD_IDLE_MS: u64 = 600_000;
pub const DEFAULT_TONBO_HOLD_RENEW_INTERVAL_MS: u64 = 60_000;
pub const MIN_TONBO_HOLD_RENEW_INTERVAL_MS: u64 = 15_000;
pub const DEFAULT_TONBO_HOLD_REQUEST_TIMEOUT_MS: u64 = 5_000;

pub const LOOPBACK_NO_PROXY_HOSTS: [&str; 3] = ["localhost", "127.0.0.1", "::1"];
pub const DEFAULT_MAX_CONCURRENT_ACP_SESSION_STARTS: usize = 2;

/// Resolved host supervisor identity passed by Electron or daemon runner via `LODY_SUPERVISOR_*`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuntimeSupervisorIdentity {
    pub instance_id: String,
    pub pid: u32,
    pub launch_mode: String,
}

/// Host lease holder that launched this process and lends it the lease. The process must still
/// find this exact holder on the live Host endpoint before relying on it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostLeaseLender {
    pub instance_id: String,
    pub pid: u32,
}

/// Mirrors `lody_ports::CHILD_CREDENTIAL_ENV_BLOCKLIST` (checked by a lody-entry test).
pub const CHILD_CREDENTIAL_AND_BOOTSTRAP_BLOCKLIST: [&str; 14] = [
    keys::ELECTRON_RUN_AS_NODE,
    keys::LODY_APP_SERVER_HOST_SECRET,
    keys::LODY_APP_SERVER_RUNNER_TOKEN,
    "LODY_CLI_TOKEN",
    "LODY_AGENT_SESSION_ID",
    "LODY_ELECTRON_BOOTSTRAP",
    keys::LODY_ELECTRON_SESSION_TOKEN,
    "LODY_GIT_CRED_BROKER_STATE_FILE",
    "LODY_GIT_CRED_BROKER_TOKEN",
    "LODY_GIT_CRED_BROKER_URL",
    "LODY_GIT_CRED_CONTEXT_TOKEN",
    "LODY_MANAGED_GH_TOKEN_SHA256",
    "GH_TOKEN",
    "GITHUB_TOKEN",
];

pub const CHILD_E2EE_ENV_PREFIX: &str = "LODY_E2EE_";
pub const CHILD_E2EE_ENV_BLOCKLIST: [&str; 2] =
    [keys::LODY_E2EE_DEV_CUSTODY, keys::LODY_E2EE_OFFER];

pub fn is_blocked_child_env_key(key: &str) -> bool {
    CHILD_CREDENTIAL_AND_BOOTSTRAP_BLOCKLIST.contains(&key)
        || CHILD_E2EE_ENV_BLOCKLIST.contains(&key)
        || key.to_ascii_uppercase().starts_with(CHILD_E2EE_ENV_PREFIX)
}

pub fn strip_blocked_child_env(env: &mut BTreeMap<String, String>) {
    env.retain(|key, _| !is_blocked_child_env_key(key));
}

/// Lody Session metadata for a user agent, independent of the adapter's ACP session id.
#[derive(Clone)]
pub struct AgentSessionIdentity {
    pub session_id: String,
    pub parent_session_id: Option<String>,
    pub opened_by_session_id: Option<String>,
    pub agent_role_id: Option<String>,
}

impl AgentSessionIdentity {
    pub fn independent(session_id: String) -> Self {
        Self {
            session_id,
            parent_session_id: None,
            opened_by_session_id: None,
            agent_role_id: None,
        }
    }

    /// Replace inherited and configured identity after launch environment resolution.
    /// Only a Tab's parent owns its workspace. An opener need not be its parent.
    pub fn apply(self, env: &mut BTreeMap<String, String>) {
        let parent = self.parent_session_id.filter(|id| !id.trim().is_empty());
        let owner = parent.as_ref().unwrap_or(&self.session_id).clone();
        let fields = [
            (keys::LODY_SESSION_ID, Some(self.session_id)),
            (keys::LODY_WORKSPACE_SESSION_ID, Some(owner)),
            (keys::LODY_PARENT_SESSION_ID, parent),
            (keys::LODY_OPENED_BY_SESSION_ID, self.opened_by_session_id),
            (keys::LODY_AGENT_ROLE_ID, self.agent_role_id),
        ];
        env.retain(|key, _| {
            !fields
                .iter()
                .any(|(name, _)| key.eq_ignore_ascii_case(name))
        });
        for (key, value) in fields {
            if let Some(id) = value.filter(|id| !id.trim().is_empty()) {
                env.insert(key.to_owned(), id);
            }
        }
    }
}

pub fn merge_loopback_no_proxy(upper: Option<&str>, lower: Option<&str>) -> String {
    let mut entries: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    for raw in [upper, lower].into_iter().flatten() {
        for part in raw.split(',') {
            let entry = part.trim();
            if entry.is_empty() {
                continue;
            }
            if entry == "*" {
                return "*".to_string();
            }
            let key = entry.to_ascii_lowercase();
            if seen.insert(key) {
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

pub fn apply_loopback_no_proxy(env: &mut BTreeMap<String, String>) {
    let merged = merge_loopback_no_proxy(
        env.get(keys::NO_PROXY).map(String::as_str),
        env.get(keys::NO_PROXY_LOWER).map(String::as_str),
    );
    env.insert(keys::NO_PROXY.to_string(), merged.clone());
    env.insert(keys::NO_PROXY_LOWER.to_string(), merged);
}

fn paths_match_executable(left: &Path, right: &Path) -> bool {
    if left == right {
        return true;
    }
    match (std::fs::canonicalize(left), std::fs::canonicalize(right)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InstallationPlatform {
    Local,
    Cloud,
}

impl InstallationPlatform {
    pub fn parse(raw: Option<&str>) -> Result<Self, String> {
        match raw.map(str::trim).filter(|s| !s.is_empty()) {
            None | Some("local") => Ok(Self::Local),
            Some("cloud") => Ok(Self::Cloud),
            Some(other) => Err(format!(
                "invalid {} value '{other}': expected 'local' or 'cloud'",
                keys::LODY_PLATFORM
            )),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::Cloud => "cloud",
        }
    }

    pub fn namespace(self) -> &'static str {
        match self {
            Self::Local => "lody-oss",
            Self::Cloud => "lody",
        }
    }

    pub fn data_directory_name(self) -> &'static str {
        match self {
            Self::Local => ".lody-oss",
            Self::Cloud => ".lody",
        }
    }
}

/// Reads `XDG_RUNTIME_DIR` from the process environment if set and non-empty.
pub fn xdg_runtime_dir() -> Option<PathBuf> {
    std::env::var(keys::XDG_RUNTIME_DIR)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

/// Reads `HOME` or `USERPROFILE` from the process environment.
/// Reads `GH_TOKEN` or `GITHUB_TOKEN` from the process environment for host GitHub polling.
pub fn github_env_token() -> Option<String> {
    std::env::var(keys::GH_TOKEN)
        .or_else(|_| std::env::var(keys::GITHUB_TOKEN))
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// Reads the user home directory (`HOME` or `USERPROFILE`) from the process environment.
/// Better Auth session token Electron hands to a freshly spawned daemon so it can mint its own
/// CLI credential on first login (mirrors TS `start.ts` `completeBootstrapLogin`).
pub fn electron_session_token() -> Option<String> {
    std::env::var(keys::LODY_ELECTRON_SESSION_TOKEN)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// Full environment snapshot for remote sensitive-path matching, mirroring
/// `packages/shared/src/node/file-preview-path-policy.ts`.
#[derive(Debug, Clone, Default)]
pub struct RemoteSensitiveEnvSnapshot {
    pub home_dir: Option<PathBuf>,
    pub lody_data_dir: Option<PathBuf>,
    pub xdg_config_home: Option<PathBuf>,
    pub xdg_data_home: Option<PathBuf>,
    pub appdata: Option<PathBuf>,
    pub local_appdata: Option<PathBuf>,
    pub system_root: Option<PathBuf>,
    pub program_data: Option<PathBuf>,
    pub env_files: Vec<PathBuf>,
    pub cloud_config_dirs: Vec<PathBuf>,
    pub docker_config: Option<PathBuf>,
    pub codex_home: Option<PathBuf>,
    pub kimi_code_home: Option<PathBuf>,
    pub grok_home: Option<PathBuf>,
    pub pi_coding_agent_dir: Option<PathBuf>,
    pub minimax_data_dir: Option<PathBuf>,
}

/// Captures process environment paths relevant to the remote sensitive-path denylist.
pub fn remote_sensitive_env_snapshot() -> RemoteSensitiveEnvSnapshot {
    let trim_path = |key: &str| {
        std::env::var_os(key)
            .filter(|v| !v.to_string_lossy().trim().is_empty())
            .map(|v| PathBuf::from(v.to_string_lossy().trim().to_string()))
    };
    let mut env_files = Vec::new();
    for key in [
        "AWS_SHARED_CREDENTIALS_FILE",
        "AWS_CONFIG_FILE",
        "GOOGLE_APPLICATION_CREDENTIALS",
        "SOPS_AGE_KEY_FILE",
    ] {
        if let Some(p) = trim_path(key) {
            env_files.push(p);
        }
    }
    if let Some(kube) = std::env::var_os("KUBECONFIG") {
        env_files.extend(std::env::split_paths(&kube).filter(|p| !p.as_os_str().is_empty()));
    }
    let mut cloud_config_dirs = Vec::new();
    for key in [
        "CLOUDSDK_CONFIG",
        "AZURE_CONFIG_DIR",
        "GNUPGHOME",
        "PASSWORD_STORE_DIR",
        "GH_CONFIG_DIR",
    ] {
        if let Some(p) = trim_path(key) {
            cloud_config_dirs.push(p);
        }
    }
    RemoteSensitiveEnvSnapshot {
        home_dir: home_dir(),
        lody_data_dir: trim_path(keys::LODY_DATA_DIR),
        xdg_config_home: trim_path(keys::XDG_CONFIG_HOME),
        xdg_data_home: trim_path("XDG_DATA_HOME"),
        appdata: trim_path(keys::APPDATA),
        local_appdata: trim_path(keys::LOCALAPPDATA),
        system_root: trim_path("SystemRoot").or_else(|| trim_path("WINDIR")),
        program_data: trim_path("ProgramData"),
        env_files,
        cloud_config_dirs,
        docker_config: trim_path("DOCKER_CONFIG"),
        codex_home: trim_path("CODEX_HOME"),
        kimi_code_home: trim_path("KIMI_CODE_HOME"),
        grok_home: trim_path("GROK_HOME"),
        pi_coding_agent_dir: trim_path("PI_CODING_AGENT_DIR"),
        minimax_data_dir: trim_path("MINIMAX_DATA_DIR"),
    }
}

/// Explicit data directory and credential locations excluded from remote file listings.
pub fn remote_sensitive_paths() -> (Option<PathBuf>, Vec<PathBuf>) {
    const VARS: &[&str] = &[
        "AWS_SHARED_CREDENTIALS_FILE",
        "AWS_CONFIG_FILE",
        "GOOGLE_APPLICATION_CREDENTIALS",
        "KUBECONFIG",
        "DOCKER_CONFIG",
        "GNUPGHOME",
        "SOPS_AGE_KEY_FILE",
        "GH_CONFIG_DIR",
        "PI_CODING_AGENT_DIR",
    ];
    let data_dir = std::env::var_os(keys::LODY_DATA_DIR)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    let mut paths = Vec::new();
    for value in VARS.iter().filter_map(std::env::var_os) {
        paths.extend(std::env::split_paths(&value).filter(|p| !p.as_os_str().is_empty()));
    }
    (data_dir, paths)
}

pub fn home_dir() -> Option<PathBuf> {
    std::env::var(keys::HOME)
        .or_else(|_| std::env::var(keys::USERPROFILE))
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

pub fn process_env_map() -> BTreeMap<String, String> {
    std::env::vars().collect()
}

pub fn shell_path() -> Option<String> {
    std::env::var(keys::SHELL).ok()
}

pub fn nodejs_mirror_urls() -> Vec<String> {
    [keys::NODEJS_ORG_MIRROR, keys::NVM_NODEJS_ORG_MIRROR]
        .into_iter()
        .filter_map(|key| std::env::var(key).ok())
        .map(|v| v.trim().trim_end_matches('/').to_string())
        .filter(|v| v.starts_with("https://") || v.starts_with("http://"))
        .collect()
}

#[derive(Clone, PartialEq, Eq)]
pub struct HostEnv {
    pub platform: InstallationPlatform,
    pub home_dir: Option<PathBuf>,
    pub data_dir: PathBuf,
    pub is_default_data_dir: bool,
    pub state_anchor_dir: Option<PathBuf>,
    pub user_identity: String,
    pub locks_dir_override: Option<PathBuf>,
    pub runtime_base_url_override: Option<String>,
    pub log_level: Option<String>,
    pub log_trace: bool,
    pub trace_events_path: Option<PathBuf>,
    pub mcp_http_disabled: bool,
    pub max_concurrent_acp_starts: usize,
    pub electron_run_as_node: Option<String>,
    pub auth_url: Option<String>,
    pub auth_site_url: Option<String>,
    pub server_url: Option<String>,
    /// True when the caller's environment explicitly set any server URL override
    /// (`LODY_SERVER_URL`, `LODY_AUTH_URL`, `LODY_AUTH_SITE_URL`, or
    /// `LODY_LORO_STREAMS_BASE_URL`), even if `InstallationPlatform::Local` dropped it.
    pub has_explicit_server_env_override: bool,
    pub loro_streams_base_url: Option<String>,
    pub desktop_selfhost_origin: Option<String>,
    pub custom_ca_bundle_path: Option<PathBuf>,
    pub loro_streams_ws_enabled: bool,
    pub loro_max_heap_mb: Option<u64>,
    pub https_proxy: Option<String>,
    pub no_proxy: Vec<String>,
    pub e2ee_dev_custody: bool,
    pub e2ee_offer_env: Option<String>,
    pub e2ee_pre_health_barrier_file: Option<PathBuf>,
    pub e2ee_wiping_barrier_file: Option<PathBuf>,
    inherited_env: BTreeMap<String, String>,
}

impl std::fmt::Debug for HostEnv {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let redacted_inherited: BTreeMap<&str, &str> = self
            .inherited_env
            .iter()
            .map(|(k, v)| {
                let display = if is_blocked_child_env_key(k) {
                    "[REDACTED]"
                } else {
                    v.as_str()
                };
                (k.as_str(), display)
            })
            .collect();
        f.debug_struct("HostEnv")
            .field("platform", &self.platform)
            .field("home_dir", &self.home_dir)
            .field("data_dir", &self.data_dir)
            .field("is_default_data_dir", &self.is_default_data_dir)
            .field("state_anchor_dir", &self.state_anchor_dir)
            .field("user_identity", &self.user_identity)
            .field("locks_dir_override", &self.locks_dir_override)
            .field("runtime_base_url_override", &self.runtime_base_url_override)
            .field("log_level", &self.log_level)
            .field("log_trace", &self.log_trace)
            .field("trace_events_path", &self.trace_events_path)
            .field("mcp_http_disabled", &self.mcp_http_disabled)
            .field("max_concurrent_acp_starts", &self.max_concurrent_acp_starts)
            .field("electron_run_as_node", &self.electron_run_as_node)
            .field("auth_url", &self.auth_url)
            .field("auth_site_url", &self.auth_site_url)
            .field("server_url", &self.server_url)
            .field(
                "has_explicit_server_env_override",
                &self.has_explicit_server_env_override,
            )
            .field("loro_streams_base_url", &self.loro_streams_base_url)
            .field("desktop_selfhost_origin", &self.desktop_selfhost_origin)
            .field("custom_ca_bundle_path", &self.custom_ca_bundle_path)
            .field("loro_streams_ws_enabled", &self.loro_streams_ws_enabled)
            .field("loro_max_heap_mb", &self.loro_max_heap_mb)
            .field("https_proxy", &self.https_proxy)
            .field("no_proxy", &self.no_proxy)
            .field("e2ee_dev_custody", &self.e2ee_dev_custody)
            .field(
                "e2ee_offer_env",
                &self.e2ee_offer_env.as_ref().map(|_| "[REDACTED]"),
            )
            .field("inherited_env", &redacted_inherited)
            .finish()
    }
}

/// Cloud composition a release build may embed so a standalone install, which has no deployer
/// environment, still connects to the cloud it was published for. Every value is `None` unless
/// the packaging step exports the `LODY_BUILD_*` variables, so ordinary builds stay local-only.
fn build_defaults() -> Vec<(&'static str, &'static str)> {
    [
        (keys::LODY_PLATFORM, option_env!("LODY_BUILD_PLATFORM")),
        (keys::LODY_AUTH_URL, option_env!("LODY_BUILD_AUTH_URL")),
        (
            keys::LODY_AUTH_SITE_URL,
            option_env!("LODY_BUILD_AUTH_SITE_URL"),
        ),
        (keys::LODY_SERVER_URL, option_env!("LODY_BUILD_SERVER_URL")),
    ]
    .into_iter()
    .filter_map(|(key, value)| value.map(|value| (key, value)))
    .collect()
}

impl HostEnv {
    pub fn from_process() -> Result<Self, String> {
        let mut inherited: BTreeMap<String, String> = std::env::vars().collect();
        let mut env = Self::from_lookup(|key| inherited.get(key).cloned())?;
        inherited.retain(|key, _| !key.to_ascii_uppercase().starts_with(CHILD_E2EE_ENV_PREFIX));
        env.inherited_env = inherited;
        Ok(env)
    }

    pub fn from_lookup<F>(lookup: F) -> Result<Self, String>
    where
        F: Fn(&str) -> Option<String>,
    {
        Self::from_lookup_with_build_defaults(lookup, &build_defaults())
    }

    /// Resolves the host environment where `defaults` supply only the variables `lookup` leaves
    /// unset, so a deployer's environment always overrides what the binary was built with.
    pub fn from_lookup_with_build_defaults<F>(
        raw_lookup: F,
        defaults: &[(&str, &str)],
    ) -> Result<Self, String>
    where
        F: Fn(&str) -> Option<String>,
    {
        let raw_trimmed = |key: &str| {
            raw_lookup(key)
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        };
        let has_explicit_server_env_override = [
            keys::LODY_SERVER_URL,
            keys::LODY_AUTH_URL,
            keys::LODY_AUTH_SITE_URL,
            keys::LODY_LORO_STREAMS_BASE_URL,
        ]
        .into_iter()
        .any(|key| raw_trimmed(key).is_some());
        let lookup = |key: &str| {
            raw_lookup(key).or_else(|| {
                defaults
                    .iter()
                    .find(|(name, _)| *name == key)
                    .map(|(_, value)| (*value).to_owned())
            })
        };
        let trimmed = |key: &str| {
            lookup(key)
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        };

        let platform = InstallationPlatform::parse(trimmed(keys::LODY_PLATFORM).as_deref())?;
        let home_dir = trimmed(keys::HOME)
            .or_else(|| trimmed(keys::USERPROFILE))
            .map(PathBuf::from);

        let explicit_data_dir = trimmed(keys::LODY_DATA_DIR);
        let is_default_data_dir = explicit_data_dir.is_none();
        let data_dir = match explicit_data_dir {
            Some(explicit) => PathBuf::from(explicit),
            None => match &home_dir {
                Some(home) => home.join(platform.data_directory_name()),
                None => PathBuf::from(platform.data_directory_name()),
            },
        };

        let state_anchor_dir = if cfg!(windows) {
            trimmed(keys::LOCALAPPDATA)
                .map(PathBuf::from)
                .or_else(|| home_dir.as_ref().map(|h| h.join("AppData").join("Local")))
                .map(|base| base.join(platform.namespace()))
        } else {
            trimmed(keys::XDG_STATE_HOME)
                .map(PathBuf::from)
                .or_else(|| home_dir.as_ref().map(|h| h.join(".local").join("state")))
                .map(|base| base.join(platform.namespace()))
        };

        let user_identity = trimmed(keys::USER)
            .or_else(|| trimmed(keys::USERNAME))
            .or_else(|| home_dir.as_ref().map(|h| h.to_string_lossy().into_owned()))
            .unwrap_or_else(|| "local".to_string())
            .trim()
            .to_ascii_lowercase();

        let locks_dir_override = trimmed(keys::LODY_LOCKS_DIR).map(PathBuf::from);
        let runtime_base_url_override = trimmed(keys::LODY_RUNTIME_BASE_URL);
        let log_level = trimmed(keys::LODY_LOG_LEVEL);
        let log_trace = trimmed(keys::LODY_LOG_TRACE)
            .is_some_and(|v| matches!(v.to_ascii_lowercase().as_str(), "1" | "true" | "yes"));
        let trace_events_path = trimmed(keys::LODY_TRACE_EVENTS_PATH).map(PathBuf::from);
        let mcp_http_disabled = trimmed(keys::LODY_MCP_HTTP_DISABLED)
            .is_some_and(|v| matches!(v.to_ascii_lowercase().as_str(), "1" | "true" | "yes"));
        let max_concurrent_acp_starts = trimmed(keys::LODY_MAX_CONCURRENT_ACP_SESSION_STARTS)
            .and_then(|v| v.parse::<usize>().ok())
            .filter(|&n| n >= 1)
            .unwrap_or(DEFAULT_MAX_CONCURRENT_ACP_SESSION_STARTS);
        let electron_run_as_node = trimmed(keys::ELECTRON_RUN_AS_NODE);
        let (auth_url, auth_site_url, server_url, loro_streams_base_url, desktop_selfhost_origin) =
            match platform {
                InstallationPlatform::Local => (None, None, None, None, None),
                InstallationPlatform::Cloud => (
                    trimmed(keys::LODY_AUTH_URL),
                    trimmed(keys::LODY_AUTH_SITE_URL),
                    trimmed(keys::LODY_SERVER_URL),
                    trimmed(keys::LODY_LORO_STREAMS_BASE_URL),
                    trimmed(keys::LODY_DESKTOP_SELFHOST_ORIGIN),
                ),
            };
        let custom_ca_bundle_path = trimmed(keys::LODY_CA_BUNDLE)
            .or_else(|| trimmed(keys::NODE_EXTRA_CA_CERTS))
            .or_else(|| trimmed(keys::SSL_CERT_FILE))
            .or_else(|| trimmed(keys::LODY_E2E_CA_CERT))
            .map(PathBuf::from);
        let loro_streams_ws_enabled = trimmed(keys::LODY_LORO_STREAMS_WS_ENABLED)
            .map(|v| !matches!(v.to_ascii_lowercase().as_str(), "0" | "false" | "no"))
            .unwrap_or(true);
        let loro_max_heap_mb =
            trimmed(keys::LODY_LORO_WASM_MAX_HEAP_MB).and_then(|v| v.parse::<u64>().ok());
        let e2ee_dev_custody = trimmed(keys::LODY_E2EE_DEV_CUSTODY)
            .is_some_and(|v| matches!(v.as_str(), "1" | "true"));
        let e2ee_offer_env = trimmed(keys::LODY_E2EE_OFFER);
        let e2ee_pre_health_barrier_file =
            trimmed(keys::LODY_E2EE_PRE_HEALTH_BARRIER_FILE).map(PathBuf::from);
        let e2ee_wiping_barrier_file =
            trimmed(keys::LODY_E2EE_WIPING_BARRIER_FILE).map(PathBuf::from);

        let https_proxy = trimmed(keys::HTTPS_PROXY)
            .or_else(|| trimmed(keys::HTTPS_PROXY_LOWER))
            .or_else(|| trimmed(keys::HTTP_PROXY))
            .or_else(|| trimmed(keys::HTTP_PROXY_LOWER))
            .or_else(|| trimmed(keys::ALL_PROXY))
            .or_else(|| trimmed(keys::ALL_PROXY_LOWER));

        let merged_no_proxy = merge_loopback_no_proxy(
            trimmed(keys::NO_PROXY).as_deref(),
            trimmed(keys::NO_PROXY_LOWER).as_deref(),
        );
        let no_proxy = merged_no_proxy
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .collect();

        let mut inherited_env = BTreeMap::new();
        for key in [
            keys::HOME,
            keys::USERPROFILE,
            keys::USER,
            keys::USERNAME,
            keys::SHELL,
            keys::COMSPEC,
            keys::COLORTERM,
            keys::ELECTRON_RUN_AS_NODE,
            keys::HTTPS_PROXY,
            keys::HTTPS_PROXY_LOWER,
            keys::HTTP_PROXY,
            keys::HTTP_PROXY_LOWER,
            keys::ALL_PROXY,
            keys::ALL_PROXY_LOWER,
            keys::NO_PROXY,
            keys::NO_PROXY_LOWER,
            keys::SORBET_DATA_DIR,
            keys::LODY_E2E,
            keys::LODY_E2E_GITHUB_API_URL,
        ] {
            if let Some(val) = lookup(key) {
                inherited_env.insert(key.to_string(), val);
            }
        }

        Ok(Self {
            platform,
            home_dir,
            data_dir,
            is_default_data_dir,
            state_anchor_dir,
            user_identity,
            locks_dir_override,
            runtime_base_url_override,
            log_level,
            log_trace,
            trace_events_path,
            mcp_http_disabled,
            max_concurrent_acp_starts,
            electron_run_as_node,
            auth_url,
            auth_site_url,
            server_url,
            has_explicit_server_env_override,
            loro_streams_base_url,
            desktop_selfhost_origin,
            custom_ca_bundle_path,
            loro_streams_ws_enabled,
            loro_max_heap_mb,
            https_proxy,
            no_proxy,
            e2ee_dev_custody,
            e2ee_offer_env,
            e2ee_pre_health_barrier_file,
            e2ee_wiping_barrier_file,
            inherited_env,
        })
    }

    pub fn locks_dir(&self, effective_data_dir: &Path) -> PathBuf {
        self.locks_dir_override
            .clone()
            .unwrap_or_else(|| effective_data_dir.join("locks"))
    }

    pub fn os_platform_tag() -> &'static str {
        if cfg!(target_os = "macos") {
            "darwin"
        } else if cfg!(target_os = "windows") {
            "win32"
        } else if cfg!(target_os = "linux") {
            "linux"
        } else {
            "other"
        }
    }

    pub fn shell_command(&self) -> (String, Vec<String>) {
        if cfg!(windows) {
            let program = self
                .inherited_env
                .get(keys::COMSPEC)
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .unwrap_or("powershell.exe")
                .to_string();
            (program, Vec::new())
        } else {
            let program = self
                .inherited_env
                .get(keys::SHELL)
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .unwrap_or("/bin/sh")
                .to_string();
            (program, vec!["-l".to_string()])
        }
    }

    /// Sorbet resolves its own store location: `SORBET_DATA_DIR`, then `~/.sorbet`.
    /// Lody never chooses a custom Sorbet data directory or migrates legacy
    /// `<LodyDataDir>/sorbet` stores, so the user's Sorbet state is shared across
    /// Lody workspaces and standalone Sorbet.
    #[must_use]
    pub fn sorbet_data_dir(&self) -> PathBuf {
        if let Some(value) = self.inherited_env.get(keys::SORBET_DATA_DIR) {
            return PathBuf::from(value);
        }
        self.home_dir
            .clone()
            .unwrap_or_else(|| self.data_dir.clone())
            .join(".sorbet")
    }

    pub fn agent_spawn_env(
        &self,
        command: &Path,
        current_exe: Option<&Path>,
    ) -> BTreeMap<String, String> {
        let mut env = self.inherited_env.clone();
        strip_blocked_child_env(&mut env);
        if let (Some(exe), Some(flag)) = (current_exe, &self.electron_run_as_node)
            && paths_match_executable(command, exe)
        {
            env.insert(keys::ELECTRON_RUN_AS_NODE.to_string(), flag.clone());
        }
        apply_loopback_no_proxy(&mut env);
        env
    }

    /// Parses validated supervisor metadata matching TS `resolveLocalSupervisorIdentity`.
    pub fn local_supervisor_identity(&self) -> Option<RuntimeSupervisorIdentity> {
        let daemon_supervised = self
            .inherited_env
            .get("LODY_DAEMON_SUPERVISED")
            .is_some_and(|v| v == "1");
        let electron_supervised = self
            .inherited_env
            .get("LODY_ELECTRON_BOOTSTRAP")
            .is_some_and(|v| v == "1");
        if daemon_supervised == electron_supervised {
            return None;
        }
        let launch_mode = if daemon_supervised {
            "daemon"
        } else {
            "electron"
        };
        if self
            .inherited_env
            .get("LODY_SUPERVISOR_CONTRACT")
            .map(String::as_str)
            != Some("3")
        {
            return None;
        }
        let instance_id = self
            .inherited_env
            .get("LODY_SUPERVISOR_INSTANCE_ID")
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())?
            .to_string();
        let pid = self
            .inherited_env
            .get("LODY_SUPERVISOR_PID")
            .map(|s| s.trim())
            .and_then(|s| s.parse::<u32>().ok())
            .filter(|&p| p > 0)?;
        let token = self
            .inherited_env
            .get("LODY_SUPERVISOR_TOKEN")
            .map(|s| s.trim())?;
        if token.len() < 32 {
            return None;
        }
        Some(RuntimeSupervisorIdentity {
            instance_id,
            pid,
            launch_mode: launch_mode.to_string(),
        })
    }

    /// The Host lease holder that launched this process: the supervisor when there is one, or
    /// the desktop app passing its own lease to `lody-app-server`.
    pub fn host_lease_lender(&self) -> Option<HostLeaseLender> {
        if let Some(supervisor) = self.local_supervisor_identity() {
            return Some(HostLeaseLender {
                instance_id: supervisor.instance_id,
                pid: supervisor.pid,
            });
        }
        Some(HostLeaseLender {
            instance_id: self.inherited_trimmed(keys::LODY_HOST_LEASE_INSTANCE_ID)?,
            pid: self
                .inherited_trimmed(keys::LODY_HOST_LEASE_PID)?
                .parse()
                .ok()
                .filter(|&pid| pid > 0)?,
        })
    }

    /// Loopback port replacing the Unix Host socket in isolated end-to-end runs.
    pub fn e2e_host_port(&self) -> Option<u16> {
        self.e2e_override(keys::LODY_E2E_LOCAL_CLI_HOST_PORT)?
            .parse()
            .ok()
            .filter(|&port| port >= 1024)
    }

    /// Named pipe replacing the Windows Host pipe in isolated end-to-end runs.
    pub fn e2e_host_pipe(&self) -> Option<String> {
        self.e2e_override(keys::LODY_E2E_LOCAL_CLI_HOST_PIPE)
            .filter(|pipe| pipe.starts_with(r"\\.\pipe\lody-e2e-"))
    }

    /// Loopback HTTP base URL replacing `https://api.github.com` in isolated E2E runs.
    pub fn e2e_github_api_url(&self) -> Option<String> {
        self.e2e_override(keys::LODY_E2E_GITHUB_API_URL)
            .filter(|url| {
                let lower = url.to_ascii_lowercase();
                lower.starts_with("http://127.0.0.1:") || lower.starts_with("http://[::1]:")
            })
    }

    /// Input of the Windows Host pipe suffix, matching Node's `os.userInfo()` and `os.homedir()`:
    /// `<uid>:<username>:<home>`, where Windows always reports uid `-1`.
    pub fn windows_host_pipe_identity(&self) -> String {
        format!(
            "-1:{}:{}",
            self.inherited_trimmed(keys::USERNAME).unwrap_or_default(),
            self.inherited_trimmed(keys::USERPROFILE)
                .unwrap_or_default()
        )
    }

    fn e2e_override(&self, key: &str) -> Option<String> {
        (self.inherited_trimmed(keys::LODY_E2E).as_deref() == Some("1"))
            .then(|| self.inherited_trimmed(key))
            .flatten()
    }

    fn inherited_trimmed(&self, key: &str) -> Option<String> {
        self.inherited_env
            .get(key)
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
    }

    /// Whether this process was launched by Electron's desktop bootstrap flow (`LODY_ELECTRON_BOOTSTRAP=1`).
    #[must_use]
    pub fn is_electron_bootstrap(&self) -> bool {
        self.inherited_env
            .get("LODY_ELECTRON_BOOTSTRAP")
            .is_some_and(|v| v == "1")
    }

    /// Whether terminal ANSI colors are permitted by `NO_COLOR` and `TERM`.
    #[must_use]
    pub fn terminal_color_allowed(&self) -> bool {
        if self.inherited_env.contains_key(keys::NO_COLOR) {
            return false;
        }
        self.inherited_env.get(keys::TERM).map(String::as_str) != Some("dumb")
    }

    pub fn automation_command_env(&self) -> BTreeMap<String, String> {
        let mut env = self.inherited_env.clone();
        strip_blocked_child_env(&mut env);
        apply_loopback_no_proxy(&mut env);
        env
    }

    pub fn sanitized_terminal_env(&self, session_id: &str) -> BTreeMap<String, String> {
        let mut env = self.inherited_env.clone();
        strip_blocked_child_env(&mut env);
        apply_loopback_no_proxy(&mut env);
        env.insert(keys::TERM.to_string(), "xterm-256color".to_string());
        let colorterm = env
            .get(keys::COLORTERM)
            .filter(|s| !s.trim().is_empty())
            .cloned()
            .unwrap_or_else(|| "truecolor".to_string());
        env.insert(keys::COLORTERM.to_string(), colorterm);
        env.insert(keys::FORCE_COLOR.to_string(), "1".to_string());
        env.insert(keys::LODY_SESSION_ID.to_string(), session_id.to_string());
        env.insert(
            keys::LODY_WORKSPACE_SESSION_ID.to_string(),
            session_id.to_string(),
        );
        env
    }

    pub fn mcp_stdio_spawn_env(
        &self,
        effective_data_dir: &Path,
        session_id: &str,
        workspace_id: &str,
        machine_id: &str,
        workdir: &Path,
        socket_path_override: Option<&Path>,
    ) -> BTreeMap<String, String> {
        let mut env = BTreeMap::new();
        for key in [
            keys::HOME,
            keys::USERPROFILE,
            keys::XDG_STATE_HOME,
            keys::LOCALAPPDATA,
        ] {
            if let Some(val) = self.inherited_env.get(key).filter(|s| !s.trim().is_empty()) {
                env.insert(key.to_string(), val.clone());
            }
        }
        if let Some(flag) = &self.electron_run_as_node {
            env.insert(keys::ELECTRON_RUN_AS_NODE.to_string(), flag.clone());
        }
        env.insert(
            keys::LODY_PLATFORM.to_string(),
            self.platform.as_str().to_string(),
        );
        env.insert(
            keys::LODY_DATA_DIR.to_string(),
            effective_data_dir.to_string_lossy().into_owned(),
        );
        if self.platform == InstallationPlatform::Cloud {
            if let Some(url) = &self.auth_url {
                env.insert(keys::LODY_AUTH_URL.to_string(), url.clone());
            }
            if let Some(url) = &self.auth_site_url {
                env.insert(keys::LODY_AUTH_SITE_URL.to_string(), url.clone());
            }
            if let Some(url) = &self.server_url {
                env.insert(keys::LODY_SERVER_URL.to_string(), url.clone());
            }
        }
        if let Some(sock) = socket_path_override {
            env.insert(
                keys::LODY_MCP_SOCKET_PATH.to_string(),
                sock.to_string_lossy().into_owned(),
            );
        }
        env.insert(
            keys::LODY_MCP_SESSION_ID.to_string(),
            session_id.to_string(),
        );
        env.insert(
            keys::LODY_MCP_WORKSPACE_ID.to_string(),
            workspace_id.to_string(),
        );
        env.insert(
            keys::LODY_MCP_MACHINE_ID.to_string(),
            machine_id.to_string(),
        );
        env.insert(
            keys::LODY_MCP_WORKDIR.to_string(),
            workdir.to_string_lossy().into_owned(),
        );
        apply_loopback_no_proxy(&mut env);
        env
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpStdioEnv {
    pub session_id: String,
    pub workspace_id: String,
    pub machine_id: String,
    pub workdir: String,
    pub socket_path_override: Option<PathBuf>,
}

impl McpStdioEnv {
    pub fn from_process() -> Result<Self, String> {
        let fallback_workdir = std::env::current_dir()
            .ok()
            .map(|p| p.to_string_lossy().into_owned());
        Self::from_lookup(|key| std::env::var(key).ok(), fallback_workdir.as_deref())
    }

    pub fn from_lookup<F>(lookup: F, fallback_workdir: Option<&str>) -> Result<Self, String>
    where
        F: Fn(&str) -> Option<String>,
    {
        let trimmed = |key: &str| {
            lookup(key)
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty() && !v.contains('\0'))
        };

        let session_id = trimmed(keys::LODY_MCP_SESSION_ID)
            .or_else(|| trimmed(keys::LODY_SESSION_ID))
            .ok_or_else(|| format!("missing {}", keys::LODY_MCP_SESSION_ID))?;
        let workspace_id = trimmed(keys::LODY_MCP_WORKSPACE_ID)
            .ok_or_else(|| format!("missing {}", keys::LODY_MCP_WORKSPACE_ID))?;
        let machine_id = trimmed(keys::LODY_MCP_MACHINE_ID)
            .ok_or_else(|| format!("missing {}", keys::LODY_MCP_MACHINE_ID))?;
        let workdir = trimmed(keys::LODY_MCP_WORKDIR)
            .or_else(|| {
                fallback_workdir
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && !s.contains('\0'))
                    .map(ToOwned::to_owned)
            })
            .ok_or_else(|| format!("missing {}", keys::LODY_MCP_WORKDIR))?;
        let socket_path_override = trimmed(keys::LODY_MCP_SOCKET_PATH).map(PathBuf::from);

        Ok(Self {
            session_id,
            workspace_id,
            machine_id,
            workdir,
            socket_path_override,
        })
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AppServerEnv {
    pub host_secret: Option<String>,
    pub runner_token: Option<String>,
    pub listen_endpoint: Option<String>,
}

impl AppServerEnv {
    pub fn from_process() -> Self {
        Self::from_lookup(|key| std::env::var(key).ok())
    }

    pub fn from_lookup<F>(lookup: F) -> Self
    where
        F: Fn(&str) -> Option<String>,
    {
        let trimmed = |key: &str| {
            lookup(key)
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty() && !v.contains('\0'))
        };
        Self {
            host_secret: trimmed(keys::LODY_APP_SERVER_HOST_SECRET),
            runner_token: trimmed(keys::LODY_APP_SERVER_RUNNER_TOKEN),
            listen_endpoint: trimmed(keys::LODY_APP_SERVER_SOCKET),
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RuntimeTestEnv {
    pub permission_timeout_ms: Option<u64>,
}

impl RuntimeTestEnv {
    pub fn from_process() -> Self {
        Self::from_lookup(|key| std::env::var(key).ok())
    }

    pub fn from_lookup<F>(lookup: F) -> Self
    where
        F: Fn(&str) -> Option<String>,
    {
        let permission_timeout_ms = lookup(keys::LODY_TEST_PERMISSION_TIMEOUT_MS)
            .and_then(|raw| raw.trim().parse::<u64>().ok())
            .filter(|ms| *ms > 0);
        Self {
            permission_timeout_ms,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ConformanceEnv {
    pub single_bin: Option<String>,
    pub baseline_bin: Option<String>,
    pub candidate_bin: Option<String>,
}

impl ConformanceEnv {
    pub fn from_process() -> Self {
        let trimmed = |key: &str| {
            std::env::var(key)
                .ok()
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        };
        Self {
            single_bin: trimmed(keys::LODY_CONFORMANCE_BIN),
            baseline_bin: trimmed(keys::LODY_CONFORMANCE_BASELINE_BIN),
            candidate_bin: trimmed(keys::LODY_CONFORMANCE_CANDIDATE_BIN),
        }
    }
}

pub fn clamp_tonbo_hold_ttl_seconds(value: f64) -> u64 {
    if !value.is_finite() {
        return DEFAULT_TONBO_HOLD_TTL_SECONDS;
    }
    let rounded = value.round();
    if rounded <= MIN_TONBO_HOLD_TTL_SECONDS as f64 {
        MIN_TONBO_HOLD_TTL_SECONDS
    } else if rounded >= MAX_TONBO_HOLD_TTL_SECONDS as f64 {
        MAX_TONBO_HOLD_TTL_SECONDS
    } else {
        rounded as u64
    }
}

pub fn resolve_tonbo_hold_renew_interval_ms(ttl_seconds: u64) -> u64 {
    let clamped = ttl_seconds.clamp(MIN_TONBO_HOLD_TTL_SECONDS, MAX_TONBO_HOLD_TTL_SECONDS);
    let third_ms = clamped.saturating_mul(1_000) / 3;
    third_ms.clamp(
        MIN_TONBO_HOLD_RENEW_INTERVAL_MS,
        DEFAULT_TONBO_HOLD_RENEW_INTERVAL_MS,
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TonboHoldEnv {
    pub socket_path: PathBuf,
    pub ttl_seconds: u64,
    pub idle_window_ms: u64,
}

impl Default for TonboHoldEnv {
    fn default() -> Self {
        Self {
            socket_path: PathBuf::from(DEFAULT_TONBO_HOLD_SOCKET),
            ttl_seconds: DEFAULT_TONBO_HOLD_TTL_SECONDS,
            idle_window_ms: DEFAULT_TONBO_HOLD_IDLE_MS,
        }
    }
}

impl TonboHoldEnv {
    pub fn from_process() -> Self {
        Self::from_lookup(|key| std::env::var(key).ok())
    }

    pub fn from_lookup<F>(lookup: F) -> Self
    where
        F: Fn(&str) -> Option<String>,
    {
        let trimmed = |key: &str| {
            lookup(key)
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        };
        let socket_path = trimmed(keys::LODY_TONBO_HOLD_SOCKET)
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(DEFAULT_TONBO_HOLD_SOCKET));
        let ttl_seconds = trimmed(keys::LODY_TONBO_HOLD_TTL_SECONDS)
            .and_then(|raw| raw.parse::<f64>().ok())
            .map(clamp_tonbo_hold_ttl_seconds)
            .unwrap_or(DEFAULT_TONBO_HOLD_TTL_SECONDS);
        let idle_window_ms = trimmed(keys::LODY_TONBO_HOLD_IDLE_MS)
            .and_then(|raw| raw.parse::<f64>().ok())
            .filter(|v| v.is_finite() && *v >= 0.0)
            .map(|v| {
                let rounded = v.round();
                if rounded >= u64::MAX as f64 {
                    u64::MAX
                } else {
                    rounded as u64
                }
            })
            .unwrap_or(DEFAULT_TONBO_HOLD_IDLE_MS);
        Self {
            socket_path,
            ttl_seconds,
            idle_window_ms,
        }
    }
}

/// Ordinary remote reads default on. An explicit value other than 1 disables them.
pub fn code_collab_v3_streams_read_enabled() -> bool {
    streams_flag_enabled(std::env::var_os(keys::LODY_CODE_COLLAB_V3_STREAMS_READ).as_deref())
}

fn streams_flag_enabled(value: Option<&std::ffi::OsStr>) -> bool {
    value.is_none_or(|v| v == "1")
}

/// Ordinary remote saves default on only while ordinary remote reads are enabled.
pub fn code_collab_v3_streams_save_enabled() -> bool {
    streams_save_enabled(
        code_collab_v3_streams_read_enabled(),
        std::env::var_os(keys::LODY_CODE_COLLAB_V3_STREAMS_SAVE).as_deref(),
    )
}

fn streams_save_enabled(read_enabled: bool, save: Option<&std::ffi::OsStr>) -> bool {
    read_enabled && streams_flag_enabled(save)
}

/// Managed hosts opt in explicitly. A cloud account or a Tonbo socket alone is insufficient.
pub fn is_managed_cloud_host() -> bool {
    managed_cloud_host(std::env::var(keys::LODY_MACHINE_HOST_TYPE).ok().as_deref())
}

fn managed_cloud_host(raw: Option<&str>) -> bool {
    raw.map(str::trim) == Some("cloud")
}

/// Returns `true` when `LODY_SCHEDULES_DISABLED=1` disables schedule execution on this host.
pub fn schedules_disabled_from_process() -> bool {
    std::env::var(keys::LODY_SCHEDULES_DISABLED).as_deref() == Ok("1")
}

/// Returns `true` when `LODY_PLUGIN_SAFE_MODE=1` disables the plugin host.
pub fn plugin_safe_mode_from_process() -> bool {
    std::env::var(keys::LODY_PLUGIN_SAFE_MODE).as_deref() == Ok("1")
}

/// Environment overrides for idle session GC and memory-pressure eviction, matching TS
/// `loadGCConfig()` defaults in `apps/cli/src/lib/session-gc-manager.ts`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionGcEnvConfig {
    pub enabled: bool,
    pub idle_timeout_ms: u64,
    pub sweep_interval_ms: u64,
    pub native_background_max_idle_ms: u64,
    pub active_child_process_max_idle_ms: u64,
    pub memory_threshold_bytes_override: Option<u64>,
    pub max_evictions_per_call: usize,
    pub pressure_recheck_attempts: usize,
    pub pressure_recheck_delay_ms: u64,
}

impl Default for SessionGcEnvConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            idle_timeout_ms: 20 * 60 * 1_000,
            sweep_interval_ms: 60 * 1_000,
            native_background_max_idle_ms: 24 * 60 * 60 * 1_000,
            active_child_process_max_idle_ms: 2 * 60 * 60 * 1_000,
            memory_threshold_bytes_override: None,
            max_evictions_per_call: 3,
            pressure_recheck_attempts: 2,
            pressure_recheck_delay_ms: 500,
        }
    }
}

impl SessionGcEnvConfig {
    pub fn from_process() -> Self {
        Self::from_lookup(|key| std::env::var(key).ok())
    }

    pub fn from_lookup<F>(lookup: F) -> Self
    where
        F: Fn(&str) -> Option<String>,
    {
        let defaults = Self::default();
        let read_u64 = |key: &str, fallback: u64| -> u64 {
            lookup(key)
                .and_then(|raw| raw.trim().parse::<u64>().ok())
                .unwrap_or(fallback)
        };
        let read_usize = |key: &str, fallback: usize| -> usize {
            lookup(key)
                .and_then(|raw| raw.trim().parse::<usize>().ok())
                .unwrap_or(fallback)
        };
        Self {
            enabled: lookup(keys::LODY_SESSION_GC_ENABLED).as_deref() != Some("false"),
            idle_timeout_ms: read_u64(
                keys::LODY_SESSION_GC_IDLE_TIMEOUT_MS,
                defaults.idle_timeout_ms,
            ),
            sweep_interval_ms: read_u64(
                keys::LODY_SESSION_GC_SWEEP_INTERVAL_MS,
                defaults.sweep_interval_ms,
            ),
            native_background_max_idle_ms: read_u64(
                keys::LODY_SESSION_GC_NATIVE_BACKGROUND_MAX_IDLE_MS,
                defaults.native_background_max_idle_ms,
            ),
            active_child_process_max_idle_ms: read_u64(
                keys::LODY_SESSION_GC_ACTIVE_CHILD_MAX_IDLE_MS,
                defaults.active_child_process_max_idle_ms,
            ),
            memory_threshold_bytes_override: lookup(keys::LODY_SESSION_GC_MEMORY_THRESHOLD_BYTES)
                .and_then(|raw| raw.trim().parse::<u64>().ok()),
            max_evictions_per_call: read_usize(
                keys::LODY_SESSION_GC_MAX_EVICTIONS_PER_CALL,
                defaults.max_evictions_per_call,
            ),
            pressure_recheck_attempts: read_usize(
                keys::LODY_SESSION_GC_PRESSURE_RECHECK_ATTEMPTS,
                defaults.pressure_recheck_attempts,
            ),
            pressure_recheck_delay_ms: read_u64(
                keys::LODY_SESSION_GC_PRESSURE_RECHECK_DELAY_MS,
                defaults.pressure_recheck_delay_ms,
            ),
        }
    }
}

/// Isolate a managed checkout from ambient Git auth, URL rewriting and trace sinks.
pub fn github_checkout_env(repository: &str, header: String) -> BTreeMap<String, String> {
    let mut env = BTreeMap::new();
    for key in [
        "PATH",
        "SystemRoot",
        "TEMP",
        "TMP",
        "TMPDIR",
        "LANG",
        "HTTPS_PROXY",
        "https_proxy",
        "NO_PROXY",
        "no_proxy",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
    ] {
        if let Ok(value) = std::env::var(key) {
            env.insert(key.to_string(), value);
        }
    }
    env.insert("GIT_CONFIG_NOSYSTEM".into(), "1".into());
    env.insert(
        "GIT_CONFIG_GLOBAL".into(),
        if cfg!(windows) { "NUL" } else { "/dev/null" }.into(),
    );
    env.insert("GIT_ALLOW_PROTOCOL".into(), "https".into());
    env.insert("GIT_CONFIG_COUNT".into(), "1".into());
    env.insert(
        "GIT_CONFIG_KEY_0".into(),
        format!("http.https://github.com/{repository}.git.extraHeader"),
    );
    env.insert("GIT_CONFIG_VALUE_0".into(), header);
    env
}

/// Isolate a GitHub checkout/fork without adding an auth header (e.g., public or local-only fork).
pub fn github_isolated_env() -> BTreeMap<String, String> {
    let mut env = github_checkout_env("", String::new());
    env.remove("GIT_CONFIG_COUNT");
    env.remove("GIT_CONFIG_KEY_0");
    env.remove("GIT_CONFIG_VALUE_0");
    env
}

const LODY_BROKER_ENV_KEYS: [&str; 5] = [
    "LODY_GIT_CRED_BROKER_URL",
    "LODY_GIT_CRED_BROKER_TOKEN",
    "LODY_GIT_CRED_CONTEXT_TOKEN",
    "LODY_GIT_CRED_CONTEXT_FILE",
    "LODY_GIT_CRED_BROKER_STATE_FILE",
];

/// Appends `(key, value)` pairs as `GIT_CONFIG_KEY_N`/`GIT_CONFIG_VALUE_N` without clobbering
/// existing `GIT_CONFIG_*` entries in `base_env` (mirrors TS `appendGitConfigEnvOverlay`).
pub fn append_git_config_env_overlay(
    base_env: &BTreeMap<String, String>,
    entries: &[(String, String)],
) -> BTreeMap<String, String> {
    if entries.is_empty() {
        return BTreeMap::new();
    }
    let base_index = base_env
        .get("GIT_CONFIG_COUNT")
        .and_then(|raw| raw.parse::<usize>().ok())
        .unwrap_or(0);
    let mut overlay = BTreeMap::new();
    for (idx, (key, value)) in entries.iter().enumerate() {
        overlay.insert(format!("GIT_CONFIG_KEY_{}", base_index + idx), key.clone());
        overlay.insert(
            format!("GIT_CONFIG_VALUE_{}", base_index + idx),
            value.clone(),
        );
    }
    overlay.insert(
        "GIT_CONFIG_COUNT".to_string(),
        (base_index + entries.len()).to_string(),
    );
    overlay
}

/// Builds a GitLab checkout environment preserving the daemon's git setup (global config,
/// credential helpers, proxies, company CAs), dropping Lody broker vars, setting
/// `GIT_TERMINAL_PROMPT=0`, and appending host-scoped `GIT_CONFIG_*` entries (mirrors TS
/// `buildGitAuthEnv` for `gitlab-config`).
pub fn gitlab_checkout_env_from(
    mut base_env: BTreeMap<String, String>,
    entries: &[(String, String)],
) -> BTreeMap<String, String> {
    for key in LODY_BROKER_ENV_KEYS {
        base_env.remove(key);
    }
    base_env.insert("GIT_TERMINAL_PROMPT".into(), "0".into());
    let overlay = append_git_config_env_overlay(&base_env, entries);
    base_env.extend(overlay);
    base_env
}

pub fn gitlab_checkout_env(entries: &[(String, String)]) -> BTreeMap<String, String> {
    gitlab_checkout_env_from(std::env::vars().collect(), entries)
}

/// Reads an arbitrary environment variable by name, trimming whitespace and returning `None`
/// when unset or blank. Intended for user-configured `envVar` names on Git host instances.
pub fn env_var_trimmed(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

/// Snapshot of Git author/committer and global config location environment variables.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GitIdentityEnv {
    pub author_name: Option<String>,
    pub author_email: Option<String>,
    pub committer_name: Option<String>,
    pub committer_email: Option<String>,
    pub git_config_global: Option<String>,
    pub xdg_config_home: Option<String>,
    pub home: Option<String>,
}

impl GitIdentityEnv {
    pub fn from_process() -> Self {
        Self::from_lookup(|k| std::env::var(k).ok())
    }

    pub fn from_lookup<F: Fn(&str) -> Option<String>>(lookup: F) -> Self {
        let trim = |k: &str| {
            lookup(k)
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty())
        };
        Self {
            author_name: trim(keys::GIT_AUTHOR_NAME),
            author_email: trim(keys::GIT_AUTHOR_EMAIL),
            committer_name: trim(keys::GIT_COMMITTER_NAME),
            committer_email: trim(keys::GIT_COMMITTER_EMAIL),
            git_config_global: lookup(keys::GIT_CONFIG_GLOBAL),
            xdg_config_home: trim(keys::XDG_CONFIG_HOME),
            home: trim(keys::HOME).or_else(|| trim(keys::USERPROFILE)),
        }
    }
}

/// Snapshot of host shell environment variables used when preparing managed GitHub shim env.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GitHubShellEnv {
    pub path: Option<String>,
    pub bash_env: Option<String>,
    pub zdotdir: Option<String>,
    pub git_config_entries: Vec<(String, String)>,
}

impl GitHubShellEnv {
    pub fn from_process() -> Self {
        let mut git_config_entries = Vec::new();
        for (k, v) in std::env::vars() {
            if is_git_config_env_key(&k) {
                git_config_entries.push((k, v));
            }
        }
        Self {
            path: std::env::var(keys::PATH).ok(),
            bash_env: std::env::var(keys::BASH_ENV).ok(),
            zdotdir: std::env::var(keys::ZDOTDIR).ok(),
            git_config_entries,
        }
    }
}

/// Returns `true` for `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<n>`, and `GIT_CONFIG_VALUE_<n>`.
pub fn is_git_config_env_key(key: &str) -> bool {
    if key == "GIT_CONFIG_COUNT" {
        return true;
    }
    if let Some(rest) = key
        .strip_prefix("GIT_CONFIG_KEY_")
        .or_else(|| key.strip_prefix("GIT_CONFIG_VALUE_"))
    {
        return !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit());
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ordinary_streams_saves_default_on_and_cannot_override_disabled_reads() {
        for enabled in [None, Some("1".as_ref())] {
            assert!(streams_flag_enabled(enabled));
            assert!(streams_save_enabled(true, enabled));
            assert!(!streams_save_enabled(false, enabled));
        }
        for value in ["0", "", " 1", "1 ", "true", "invalid"] {
            let disabled = Some(value.as_ref());
            assert!(!streams_flag_enabled(disabled));
            assert!(!streams_save_enabled(true, disabled));
        }
    }

    #[test]
    fn managed_cloud_host_requires_explicit_ts_compatible_opt_in() {
        assert!(managed_cloud_host(Some(" cloud ")));
        for raw in [None, Some(""), Some("user"), Some("Cloud"), Some("1")] {
            assert!(!managed_cloud_host(raw));
        }
    }

    #[test]
    fn managed_git_auth_is_transient_and_exactly_repo_scoped() {
        let env = github_checkout_env("example/project", "Authorization: Basic synthetic".into());
        let probe = |target: &str| {
            std::process::Command::new("git")
                .env_clear()
                .envs(&env)
                .args(["config", "--get-urlmatch", "http.extraHeader", target])
                .output()
                .unwrap()
        };
        let result = probe("https://github.com/example/project.git");
        assert!(result.status.success());
        assert_eq!(
            String::from_utf8(result.stdout).unwrap().trim(),
            "Authorization: Basic synthetic"
        );
        assert!(
            !probe("https://github.com/example/other.git")
                .status
                .success()
        );
        assert!(
            !probe("https://example.invalid/example/project.git")
                .status
                .success()
        );
    }

    #[test]
    fn mcp_stdio_env_clears_cloud_endpoints_in_local_mode_and_omits_credentials() {
        let mut raw = BTreeMap::new();
        raw.insert(keys::LODY_PLATFORM.to_string(), "local".to_string());
        raw.insert(keys::HOME.to_string(), "/Users/alice".to_string());
        raw.insert(
            keys::LODY_SERVER_URL.to_string(),
            "https://api.lody.ai".to_string(),
        );
        raw.insert(
            keys::LODY_AUTH_URL.to_string(),
            "https://auth.lody.ai".to_string(),
        );
        raw.insert("GH_TOKEN".to_string(), "ghp_secret".to_string());
        raw.insert("LODY_CLI_TOKEN".to_string(), "cli_secret".to_string());

        let host_env = HostEnv::from_lookup(|k| raw.get(k).cloned()).unwrap();
        let child_env = host_env.mcp_stdio_spawn_env(
            Path::new("/Users/alice/.lody-oss"),
            "sess-1",
            "local",
            "machine-1",
            Path::new("/Users/alice/repo"),
            Some(Path::new("/tmp/custom-control.sock")),
        );

        assert_eq!(
            child_env.get(keys::LODY_PLATFORM).map(String::as_str),
            Some("local")
        );
        assert!(!child_env.contains_key(keys::LODY_SERVER_URL));
        assert!(!child_env.contains_key(keys::LODY_AUTH_URL));
        assert!(!child_env.contains_key("GH_TOKEN"));
        assert!(!child_env.contains_key("LODY_CLI_TOKEN"));
        assert_eq!(
            child_env
                .get(keys::LODY_MCP_SOCKET_PATH)
                .map(String::as_str),
            Some("/tmp/custom-control.sock")
        );

        let parsed = McpStdioEnv::from_lookup(|k| child_env.get(k).cloned(), None).unwrap();
        assert_eq!(parsed.session_id, "sess-1");
        assert_eq!(parsed.workspace_id, "local");
        assert_eq!(parsed.machine_id, "machine-1");
        assert_eq!(parsed.workdir, "/Users/alice/repo");
        assert_eq!(
            parsed.socket_path_override,
            Some(PathBuf::from("/tmp/custom-control.sock"))
        );
    }

    #[test]
    fn e2ee_env_parsing_redacts_debug_and_strips_child_process_environments() {
        let raw_offer = "offer-secret-token-xyz-123";
        let mut raw = BTreeMap::new();
        raw.insert(keys::HOME.to_string(), "/Users/alice".to_string());
        raw.insert(keys::LODY_E2EE_DEV_CUSTODY.to_string(), "1".to_string());
        raw.insert(
            keys::LODY_E2EE_OFFER.to_string(),
            format!("  {raw_offer}  "),
        );

        let mut host_env = HostEnv::from_lookup(|k| raw.get(k).cloned()).unwrap();
        assert!(host_env.e2ee_dev_custody);
        assert_eq!(host_env.e2ee_offer_env.as_deref(), Some(raw_offer));

        // Seed inherited_env as HostEnv::from_process() would when LODY_E2EE_* is present.
        host_env
            .inherited_env
            .insert(keys::LODY_E2EE_DEV_CUSTODY.to_string(), "1".to_string());
        host_env
            .inherited_env
            .insert(keys::LODY_E2EE_OFFER.to_string(), raw_offer.to_string());
        host_env.inherited_env.insert(
            "LODY_E2EE_CUSTOM_CREDENTIAL".to_string(),
            "custom-secret".to_string(),
        );
        host_env.inherited_env.insert(
            "lody_e2ee_lowercase_token".to_string(),
            "lower-secret".to_string(),
        );

        let debug_output = format!("{host_env:?}");
        assert!(!debug_output.contains(raw_offer));
        assert!(!debug_output.contains("custom-secret"));
        assert!(!debug_output.contains("lower-secret"));
        assert!(debug_output.contains("[REDACTED]"));

        for child_env in [
            host_env.agent_spawn_env(Path::new("/usr/local/bin/claude"), None),
            host_env.automation_command_env(),
            host_env.sanitized_terminal_env("sess-e2ee"),
            host_env.mcp_stdio_spawn_env(
                Path::new("/Users/alice/.lody-oss"),
                "sess-e2ee",
                "ws-1",
                "m-1",
                Path::new("/Users/alice/repo"),
                None,
            ),
        ] {
            assert!(!child_env.contains_key(keys::LODY_E2EE_DEV_CUSTODY));
            assert!(!child_env.contains_key(keys::LODY_E2EE_OFFER));
            assert!(!child_env.contains_key("LODY_E2EE_CUSTOM_CREDENTIAL"));
            assert!(!child_env.contains_key("lody_e2ee_lowercase_token"));
        }

        // Only exact "1" or "true" (after trimming) enables e2ee_dev_custody.
        for (raw_val, expected) in [
            ("1", true),
            ("true", true),
            (" true ", true),
            ("TRUE", false),
            ("yes", false),
            ("0", false),
            ("false", false),
            ("", false),
        ] {
            let vars = BTreeMap::from([(keys::LODY_E2EE_DEV_CUSTODY.to_string(), raw_val.into())]);
            let parsed = HostEnv::from_lookup(|k| vars.get(k).cloned()).unwrap();
            assert_eq!(parsed.e2ee_dev_custody, expected, "raw_val={raw_val:?}");
        }

        let unset = HostEnv::from_lookup(|_| None).unwrap();
        assert!(!unset.e2ee_dev_custody);
        assert_eq!(unset.e2ee_offer_env, None);
    }

    /// A standalone install has no deployer environment: its build-time cloud composition
    /// applies, and anything the caller does set (even a different platform) wins.
    #[test]
    fn build_defaults_fill_only_what_the_environment_leaves_unset() {
        let defaults = [
            (keys::LODY_PLATFORM, "cloud"),
            (keys::LODY_AUTH_URL, "https://auth.example.test"),
            (keys::LODY_AUTH_SITE_URL, "https://site.example.test"),
            (keys::LODY_SERVER_URL, "https://server.example.test"),
        ];
        let bare = HostEnv::from_lookup_with_build_defaults(|_| None, &defaults).unwrap();
        assert_eq!(bare.platform, InstallationPlatform::Cloud);
        assert_eq!(bare.auth_url.as_deref(), Some("https://auth.example.test"));
        assert_eq!(
            bare.server_url.as_deref(),
            Some("https://server.example.test")
        );

        let overridden = BTreeMap::from([
            (keys::LODY_PLATFORM.to_string(), "local".to_string()),
            (
                keys::LODY_SERVER_URL.to_string(),
                "https://other.test".to_string(),
            ),
        ]);
        let local =
            HostEnv::from_lookup_with_build_defaults(|k| overridden.get(k).cloned(), &defaults)
                .unwrap();
        assert_eq!(local.platform, InstallationPlatform::Local);
        assert_eq!(local.server_url, None);
        let mut cloud = overridden;
        cloud.insert(keys::LODY_PLATFORM.to_string(), "cloud".to_string());
        let cloud =
            HostEnv::from_lookup_with_build_defaults(|k| cloud.get(k).cloned(), &defaults).unwrap();
        assert_eq!(cloud.server_url.as_deref(), Some("https://other.test"));
        assert_eq!(cloud.auth_url.as_deref(), Some("https://auth.example.test"));
    }

    #[test]
    fn tonbo_hold_env_resolves_socket_clamped_ttl_and_idle_window() {
        let empty = TonboHoldEnv::from_lookup(|_| None);
        assert_eq!(empty.socket_path, PathBuf::from(DEFAULT_TONBO_HOLD_SOCKET));
        assert_eq!(empty.ttl_seconds, 600);
        assert_eq!(empty.idle_window_ms, 600_000);

        let custom = BTreeMap::from([
            (
                keys::LODY_TONBO_HOLD_SOCKET.to_string(),
                "  /tmp/custom.sock  ".to_string(),
            ),
            (
                keys::LODY_TONBO_HOLD_TTL_SECONDS.to_string(),
                "15".to_string(),
            ),
            (
                keys::LODY_TONBO_HOLD_IDLE_MS.to_string(),
                "120000".to_string(),
            ),
        ]);
        let parsed = TonboHoldEnv::from_lookup(|k| custom.get(k).cloned());
        assert_eq!(parsed.socket_path, PathBuf::from("/tmp/custom.sock"));
        assert_eq!(parsed.ttl_seconds, 60);
        assert_eq!(parsed.idle_window_ms, 120_000);

        let upper = BTreeMap::from([
            (
                keys::LODY_TONBO_HOLD_TTL_SECONDS.to_string(),
                "9999".to_string(),
            ),
            (keys::LODY_TONBO_HOLD_IDLE_MS.to_string(), "-10".to_string()),
        ]);
        let parsed_upper = TonboHoldEnv::from_lookup(|k| upper.get(k).cloned());
        assert_eq!(parsed_upper.ttl_seconds, 3600);
        assert_eq!(parsed_upper.idle_window_ms, 600_000);

        let bad = BTreeMap::from([(
            keys::LODY_TONBO_HOLD_TTL_SECONDS.to_string(),
            "not-a-number".to_string(),
        )]);
        assert_eq!(
            TonboHoldEnv::from_lookup(|k| bad.get(k).cloned()).ttl_seconds,
            600
        );
        assert_eq!(resolve_tonbo_hold_renew_interval_ms(60), 20_000);
        assert_eq!(resolve_tonbo_hold_renew_interval_ms(600), 60_000);
    }

    #[test]
    fn explicit_server_env_override_tracks_raw_env_even_in_local_mode() {
        let defaults = [
            (keys::LODY_PLATFORM, "cloud"),
            (keys::LODY_AUTH_URL, "https://auth.example.test"),
            (keys::LODY_AUTH_SITE_URL, "https://site.example.test"),
            (keys::LODY_SERVER_URL, "https://server.example.test"),
        ];
        let bare = HostEnv::from_lookup_with_build_defaults(|_| None, &defaults).unwrap();
        assert!(!bare.has_explicit_server_env_override);
        let bare_local = HostEnv::from_lookup(|_| None).unwrap();
        assert!(!bare_local.has_explicit_server_env_override);

        for key in [
            keys::LODY_SERVER_URL,
            keys::LODY_AUTH_URL,
            keys::LODY_AUTH_SITE_URL,
            keys::LODY_LORO_STREAMS_BASE_URL,
        ] {
            let blank = HostEnv::from_lookup(|k| (k == key).then(|| "   ".to_string())).unwrap();
            assert!(
                !blank.has_explicit_server_env_override,
                "blank {key} must not count as explicit override"
            );

            for platform in [None, Some("local")] {
                let env = HostEnv::from_lookup(|k| {
                    if k == key {
                        Some("https://override.example".to_string())
                    } else if k == keys::LODY_PLATFORM {
                        platform.map(ToOwned::to_owned)
                    } else {
                        None
                    }
                })
                .unwrap();
                assert_eq!(env.platform, InstallationPlatform::Local);
                assert!(
                    env.has_explicit_server_env_override,
                    "raw {key} must set has_explicit_server_env_override even for platform={platform:?}"
                );
                assert_eq!(env.server_url, None);
                assert_eq!(env.auth_url, None);
                assert_eq!(env.auth_site_url, None);
                assert_eq!(env.loro_streams_base_url, None);
            }
        }
    }

    #[test]
    fn sorbet_data_dir_uses_sorbet_env_then_home() {
        let lookup = |entries: &[(&str, &str)]| {
            HostEnv::from_lookup(|key| {
                entries
                    .iter()
                    .find(|(name, _)| *name == key)
                    .map(|(_, value)| (*value).to_string())
            })
            .unwrap()
        };
        let home = lookup(&[(keys::HOME, "/home/tester")]);
        assert_eq!(
            home.sorbet_data_dir(),
            PathBuf::from("/home/tester/.sorbet")
        );

        let overridden = lookup(&[
            (keys::HOME, "/home/tester"),
            (keys::SORBET_DATA_DIR, "/custom/sorbet"),
        ]);
        assert_eq!(
            overridden.sorbet_data_dir(),
            PathBuf::from("/custom/sorbet")
        );
    }

    #[test]
    fn e2e_github_api_url_requires_e2e_flag_and_loopback_http() {
        let lookup = |entries: &[(&str, &str)]| {
            HostEnv::from_lookup(|key| {
                entries
                    .iter()
                    .find(|(name, _)| *name == key)
                    .map(|(_, value)| (*value).to_string())
            })
            .unwrap()
        };
        assert_eq!(
            lookup(&[(keys::LODY_E2E_GITHUB_API_URL, "http://127.0.0.1:4321")])
                .e2e_github_api_url(),
            None
        );
        assert_eq!(
            lookup(&[
                (keys::LODY_E2E, "1"),
                (keys::LODY_E2E_GITHUB_API_URL, "https://evil.example.com"),
            ])
            .e2e_github_api_url(),
            None
        );
        assert_eq!(
            lookup(&[
                (keys::LODY_E2E, "1"),
                (keys::LODY_E2E_GITHUB_API_URL, "http://127.0.0.1:4321"),
            ])
            .e2e_github_api_url()
            .as_deref(),
            Some("http://127.0.0.1:4321")
        );
        assert_eq!(
            lookup(&[
                (keys::LODY_E2E, "1"),
                (keys::LODY_E2E_GITHUB_API_URL, "http://[::1]:4321"),
            ])
            .e2e_github_api_url()
            .as_deref(),
            Some("http://[::1]:4321")
        );
    }
}
