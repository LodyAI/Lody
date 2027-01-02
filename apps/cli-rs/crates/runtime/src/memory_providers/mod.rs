//! Memory providers (`machine/memory`) for the Rust daemon.
//!
//! Mirrors `apps/cli/src/lib/memory-providers.ts`, `everme-provider.ts`,
//! `powercontext-provider.ts`, `memory-command-runner.ts`, and `everme-node.ts`.

pub(crate) mod everme;
pub(crate) mod everme_node;
pub(crate) mod powercontext;

#[cfg(test)]
mod tests;

use async_trait::async_trait;
use everme::{EverMeMemoryProvider, ProvisionNodeFn};
use everme_node::{ensure_everme_node, with_everme_node};
use lody_ports::{ClockPort, DataPlaneSyncPort, PortError, PortErrorKind, PortResult, WorkspaceId};
use powercontext::PowerContextMemoryProvider;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

const MAX_COMMAND_OUTPUT_BYTES: usize = 1024 * 1024;
const NMEM_TIMEOUT: Duration = Duration::from_secs(15);
const EVERCLI_TIMEOUT: Duration = Duration::from_secs(20);
const NPM_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const POWERCONTEXT_TIMEOUT: Duration = Duration::from_secs(60);
const POWERCONTEXT_SETUP_TIMEOUT: Duration = Duration::from_secs(10 * 60);

const GENERIC_ERROR_MESSAGE: &str =
    "Memory provider request failed. Check the provider and refresh.";
const LOCAL_ONLY_ERROR_MESSAGE: &str =
    "This memory provider can only be set up on the machine it runs on.";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CommandExit {
    Ok,
    NotFound,
    Code(i32),
    Failed,
}

#[derive(Debug, Clone)]
pub(crate) struct CommandResult {
    pub(crate) stdout: String,
    pub(crate) stderr: String,
    pub(crate) exit: CommandExit,
}

#[async_trait]
pub(crate) trait MemoryCommandRunner: Send + Sync {
    async fn run(&self, args: &[&str]) -> CommandResult;
}

/// Workspace settings bridge for agent-connect providers (PowerContext Pi disconnect).
pub(crate) trait MemoryProviderHost: Send + Sync {
    fn pi_extension_selections(&self) -> PortResult<Vec<String>>;
    fn unselect_pi_extensions(&self, paths: &[String]) -> PortResult<()>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum MemoryProviderStatus {
    Ready,
    NotInstalled,
    NotRunning,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum MemoryAgentIntegration {
    Hook,
    Mcp,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum MemoryAgentNotice {
    AbsentOnMachine,
    CheckFailed,
    CloudDisconnected,
    ConnectFailed,
    DisconnectFailed,
    ProviderOutdated,
    SelectExtension,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MemoryIdentity {
    pub(crate) id: String,
    pub(crate) name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) role: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MemoryAgent {
    pub(crate) id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) aliases: Option<Vec<String>>,
    pub(crate) display_name: String,
    pub(crate) integration: MemoryAgentIntegration,
    pub(crate) supported: bool,
    pub(crate) connectable: bool,
    pub(crate) connected: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) notice: Option<MemoryAgentNotice>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum MemorySignInStatus {
    Pending,
    Approved,
    Expired,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MemorySignIn {
    pub(crate) status: MemorySignInStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) verification_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) user_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) expires_in_sec: Option<u64>,
}

impl MemorySignIn {
    pub(crate) fn pending_minimal() -> Self {
        Self {
            status: MemorySignInStatus::Pending,
            verification_url: None,
            user_code: None,
            expires_in_sec: None,
        }
    }

    pub(crate) fn approved() -> Self {
        Self {
            status: MemorySignInStatus::Approved,
            verification_url: None,
            user_code: None,
            expires_in_sec: None,
        }
    }

    pub(crate) fn expired() -> Self {
        Self {
            status: MemorySignInStatus::Expired,
            verification_url: None,
            user_code: None,
            expires_in_sec: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum MemoryInstallFailure {
    NpmMissing,
    Permission,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum MemoryInstallStatus {
    Running,
    Done,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum MemoryInstallStep {
    Runtime,
    Provider,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MemoryInstall {
    pub(crate) status: MemoryInstallStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) step: Option<MemoryInstallStep>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) failure: Option<MemoryInstallFailure>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MemoryUninstall {
    pub(crate) status: MemoryInstallStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) failure: Option<MemoryInstallFailure>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum MemoryAgentsJobStatus {
    Running,
    Done,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MemoryAgentsJob {
    pub(crate) status: MemoryAgentsJobStatus,
}

#[derive(Debug, Clone)]
pub(crate) struct MemoryAgentsSnapshot {
    pub(crate) job: MemoryAgentsJob,
    pub(crate) agents: Option<Vec<MemoryAgent>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MemoryProviderResponse {
    #[serde(rename = "type")]
    pub(crate) kind: &'static str,
    pub(crate) status: MemoryProviderStatus,
    pub(crate) memories: Vec<MemoryIdentity>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) agents: Option<Vec<MemoryAgent>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) account: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) sign_in: Option<MemorySignIn>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) install: Option<MemoryInstall>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) uninstall: Option<MemoryUninstall>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) agents_job: Option<MemoryAgentsJob>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) error: Option<String>,
}

impl MemoryProviderResponse {
    fn error(message: &str) -> Self {
        Self {
            kind: "machine/memory",
            status: MemoryProviderStatus::Error,
            memories: Vec::new(),
            agents: None,
            account: None,
            sign_in: None,
            install: None,
            uninstall: None,
            agents_job: None,
            error: Some(message.to_string()),
        }
    }

    fn bare(status: MemoryProviderStatus) -> Self {
        Self {
            kind: "machine/memory",
            status,
            memories: Vec::new(),
            agents: None,
            account: None,
            sign_in: None,
            install: None,
            uninstall: None,
            agents_job: None,
            error: None,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MemoryCreateInput {
    pub(crate) id: String,
    pub(crate) name: String,
    #[serde(default)]
    pub(crate) description: Option<String>,
    #[serde(default)]
    pub(crate) role: Option<String>,
    #[serde(default)]
    pub(crate) default_space: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum MemoryProviderRequest {
    #[serde(rename_all = "camelCase")]
    List {
        provider_id: String,
        #[serde(default)]
        fresh: Option<bool>,
    },
    #[serde(rename_all = "camelCase")]
    Create {
        provider_id: String,
        input: MemoryCreateInput,
    },
    #[serde(rename_all = "camelCase")]
    Update {
        provider_id: String,
        input: MemoryCreateInput,
    },
    #[serde(rename_all = "camelCase")]
    Connect {
        provider_id: String,
        targets: Vec<String>,
    },
    #[serde(rename_all = "camelCase")]
    Disconnect {
        provider_id: String,
        targets: Vec<String>,
    },
    #[serde(rename_all = "camelCase")]
    SignIn { provider_id: String },
    #[serde(rename_all = "camelCase")]
    SignInPoll { provider_id: String },
    #[serde(rename_all = "camelCase")]
    Install { provider_id: String },
    #[serde(rename_all = "camelCase")]
    InstallPoll { provider_id: String },
    #[serde(rename_all = "camelCase")]
    Uninstall { provider_id: String },
    #[serde(rename_all = "camelCase")]
    UninstallPoll { provider_id: String },
    #[serde(rename_all = "camelCase")]
    ConnectPoll { provider_id: String },
}

impl MemoryProviderRequest {
    fn provider_id(&self) -> &str {
        match self {
            Self::List { provider_id, .. }
            | Self::Create { provider_id, .. }
            | Self::Update { provider_id, .. }
            | Self::Connect { provider_id, .. }
            | Self::Disconnect { provider_id, .. }
            | Self::SignIn { provider_id }
            | Self::SignInPoll { provider_id }
            | Self::Install { provider_id }
            | Self::InstallPoll { provider_id }
            | Self::Uninstall { provider_id }
            | Self::UninstallPoll { provider_id }
            | Self::ConnectPoll { provider_id } => provider_id,
        }
    }

    fn validate(&self) -> Result<(), String> {
        let pid = self.provider_id();
        if pid.is_empty() || pid.len() > 100 {
            return Err("invalid providerId".to_string());
        }
        match self {
            Self::List { fresh, .. } => {
                if *fresh == Some(false) {
                    return Err("fresh must be true when provided".to_string());
                }
            }
            Self::Create { input, .. } | Self::Update { input, .. } => {
                validate_create_input(input)?;
            }
            Self::Connect { targets, .. } | Self::Disconnect { targets, .. } => {
                if targets.is_empty() || targets.len() > 50 {
                    return Err("targets must have 1..=50 entries".to_string());
                }
                for target in targets {
                    let trimmed = target.trim();
                    if trimmed.is_empty() || trimmed.len() > 100 {
                        return Err("invalid target".to_string());
                    }
                }
            }
            _ => {}
        }
        Ok(())
    }
}

fn validate_create_input(input: &MemoryCreateInput) -> Result<(), String> {
    let bytes = input.id.as_bytes();
    if bytes.is_empty()
        || bytes.len() > 128
        || !bytes[0].is_ascii_alphanumeric()
        || !bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(*b, b'.' | b'_' | b'-'))
    {
        return Err("invalid memory id".to_string());
    }
    let name = input.name.trim();
    if name.is_empty() || name.chars().count() > 200 {
        return Err("invalid memory name".to_string());
    }
    if input
        .description
        .as_deref()
        .is_some_and(|d| d.chars().count() > 2000)
    {
        return Err("description too long".to_string());
    }
    if input
        .role
        .as_deref()
        .is_some_and(|r| r.chars().count() > 200)
    {
        return Err("role too long".to_string());
    }
    if input
        .default_space
        .as_deref()
        .is_some_and(|s| s.chars().count() > 200)
    {
        return Err("defaultSpace too long".to_string());
    }
    Ok(())
}

/// Providers that reach one person's account or local agent configs and are
/// refused on relayed (plaintext Streams) requests.
pub(crate) fn is_local_only_memory_provider(provider_id: &str) -> bool {
    matches!(provider_id, "everme" | "powercontext")
}

/// Computes the extra environment variables for a session's `MemoryBinding`.
/// Matches TS `memoryEnvironment(binding)`.
pub(crate) fn memory_environment(binding: Option<&Value>) -> PortResult<BTreeMap<String, String>> {
    let Some(raw) = binding else {
        return Ok(BTreeMap::new());
    };
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Binding {
        provider_id: String,
        memory_id: String,
    }
    let parsed: Binding = serde_json::from_value(raw.clone()).map_err(|err| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("Invalid memory binding: {err}"),
        )
    })?;
    let provider_id = parsed.provider_id.trim();
    let memory_id = parsed.memory_id.trim();
    if provider_id.is_empty()
        || provider_id.len() > 100
        || memory_id.is_empty()
        || memory_id.len() > 200
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Invalid memory binding",
        ));
    }
    let mut env = BTreeMap::new();
    match provider_id {
        "nowledge-mem" => {
            env.insert(
                lody_env::keys::NMEM_AGENT_ID.to_string(),
                memory_id.to_string(),
            );
        }
        "everme" | "powercontext" => {}
        other => {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("Unsupported memory provider: {other}"),
            ));
        }
    }
    Ok(env)
}

/// Applies a turn's optional `inputConfig.memory` binding to the agent launch
/// config environment and appends its identity to the reconfiguration digest.
pub(crate) fn apply_turn_memory_binding(
    raw_turn_input_cfg: Option<&Value>,
    cfg_env: &mut BTreeMap<String, String>,
    mcp_selection_digest: &mut String,
) -> PortResult<()> {
    let binding = raw_turn_input_cfg
        .and_then(|c| c.get("memory"))
        .filter(|v| !v.is_null());
    let mem_env = memory_environment(binding)?;
    cfg_env.extend(mem_env);
    if let Some(binding) = binding {
        let p = binding
            .get("providerId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let m = binding
            .get("memoryId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        mcp_selection_digest.push_str(&format!("|mem:{p}:{m}"));
    }
    Ok(())
}

/// Strips inherited `npm_config_*` variables so nested `npm install --global`
/// never inherits a parent package manager's checkout prefix.
pub(crate) fn without_inherited_package_manager_config(env: &mut BTreeMap<String, String>) {
    env.retain(|k, _| !k.to_ascii_lowercase().starts_with("npm_config_"));
}

#[derive(Clone, Copy)]
enum RunnerEnvMode {
    Plain,
    EverMe,
    PowerContext,
}

struct SubprocessCommandRunner {
    command: String,
    timeout: Duration,
    env_mode: RunnerEnvMode,
    home_dir: Option<PathBuf>,
    work_dir: Option<PathBuf>,
}

#[async_trait]
impl MemoryCommandRunner for SubprocessCommandRunner {
    async fn run(&self, args: &[&str]) -> CommandResult {
        let mut env = lody_env::process_env_map();
        match self.env_mode {
            RunnerEnvMode::Plain => {}
            RunnerEnvMode::EverMe => {
                without_inherited_package_manager_config(&mut env);
                if let Some(home) = &self.home_dir {
                    with_everme_node(&mut env, home);
                }
            }
            RunnerEnvMode::PowerContext => {
                without_inherited_package_manager_config(&mut env);
                env.remove(lody_env::keys::FORCE_COLOR);
                env.insert(lody_env::keys::NO_COLOR.to_string(), "1".to_string());
            }
        }

        let mut cmd = tokio::process::Command::new(&self.command);
        cmd.args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .env_clear()
            .envs(&env);

        if let Some(dir) = &self.work_dir {
            drop(std::fs::create_dir_all(dir));
            cmd.current_dir(dir);
        }

        let child = match cmd.spawn() {
            Ok(child) => child,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                return CommandResult {
                    stdout: String::new(),
                    stderr: String::new(),
                    exit: CommandExit::NotFound,
                };
            }
            Err(_) => {
                return CommandResult {
                    stdout: String::new(),
                    stderr: String::new(),
                    exit: CommandExit::Failed,
                };
            }
        };

        let output = match tokio::time::timeout(self.timeout, child.wait_with_output()).await {
            Ok(Ok(out)) => out,
            _ => {
                return CommandResult {
                    stdout: String::new(),
                    stderr: String::new(),
                    exit: CommandExit::Failed,
                };
            }
        };

        let truncate = |mut bytes: Vec<u8>| {
            if bytes.len() > MAX_COMMAND_OUTPUT_BYTES {
                bytes.truncate(MAX_COMMAND_OUTPUT_BYTES);
            }
            String::from_utf8_lossy(&bytes).into_owned()
        };
        let exit = if output.status.success() {
            CommandExit::Ok
        } else if let Some(code) = output.status.code() {
            CommandExit::Code(code)
        } else {
            CommandExit::Failed
        };
        CommandResult {
            stdout: truncate(output.stdout),
            stderr: truncate(output.stderr),
            exit,
        }
    }
}

pub(crate) struct NowledgeMemoryProvider {
    run: Arc<dyn MemoryCommandRunner>,
}

impl NowledgeMemoryProvider {
    pub(crate) fn new(run: Arc<dyn MemoryCommandRunner>) -> Self {
        Self { run }
    }

    async fn run_json(&self, args: &[&str]) -> Result<Value, String> {
        let result = self.run.run(args).await;
        if !matches!(result.exit, CommandExit::Ok) {
            return Err(
                "Nowledge Mem command failed. Refresh its status and try again.".to_string(),
            );
        }
        serde_json::from_str(&result.stdout)
            .map_err(|_| "Nowledge Mem returned unreadable JSON.".to_string())
    }

    async fn probe(&self) -> MemoryProviderStatus {
        let result = self.run.run(&["status", "-j"]).await;
        if matches!(result.exit, CommandExit::NotFound) {
            return MemoryProviderStatus::NotInstalled;
        }
        #[derive(Deserialize)]
        struct StatusPayload {
            status: String,
        }
        match serde_json::from_str::<StatusPayload>(&result.stdout) {
            Ok(parsed) => {
                if matches!(parsed.status.as_str(), "ok" | "healthy")
                    && matches!(result.exit, CommandExit::Ok)
                {
                    MemoryProviderStatus::Ready
                } else {
                    MemoryProviderStatus::NotRunning
                }
            }
            Err(_) => {
                if matches!(result.exit, CommandExit::Ok) {
                    MemoryProviderStatus::Error
                } else {
                    MemoryProviderStatus::NotRunning
                }
            }
        }
    }

    async fn list(&self) -> Result<Vec<MemoryIdentity>, String> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct ProfilesPayload {
            agent_profiles: Vec<ProfileRow>,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct ProfileRow {
            id: String,
            #[serde(default)]
            display_name: Option<String>,
            #[serde(default)]
            description: Option<String>,
            #[serde(default)]
            role: Option<String>,
        }
        let raw = self.run_json(&["agents", "list", "-j"]).await?;
        let parsed: ProfilesPayload = serde_json::from_value(raw)
            .map_err(|_| "Nowledge Mem returned an invalid profile list.".to_string())?;
        let mut out = Vec::with_capacity(parsed.agent_profiles.len());
        for profile in parsed.agent_profiles {
            if profile.id.is_empty() {
                return Err("Nowledge Mem returned a profile without an id.".to_string());
            }
            let name = profile
                .display_name
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| profile.id.clone());
            out.push(MemoryIdentity {
                id: profile.id,
                name,
                description: profile.description,
                role: profile.role,
            });
        }
        Ok(out)
    }

    async fn create(&self, input: &MemoryCreateInput) -> Result<(), String> {
        let mut args: Vec<&str> = vec![
            "agents",
            "enroll",
            &input.id,
            "-j",
            "--source-app",
            "lody.ai",
        ];
        if !input.name.is_empty() {
            args.push("--name");
            args.push(&input.name);
        }
        if let Some(desc) = input.description.as_deref().filter(|s| !s.is_empty()) {
            args.push("--description");
            args.push(desc);
        }
        if let Some(role) = input.role.as_deref().filter(|s| !s.is_empty()) {
            args.push("--role");
            args.push(role);
        }
        if let Some(space) = input.default_space.as_deref().filter(|s| !s.is_empty()) {
            args.push("--default-space");
            args.push(space);
        }
        self.run_json(&args).await.map(|_| ())
    }

    async fn update(&self, input: &MemoryCreateInput) -> Result<(), String> {
        let mut args: Vec<&str> = vec!["agents", "set", &input.id, "-j"];
        args.push("--name");
        args.push(&input.name);
        if let Some(desc) = input.description.as_deref() {
            args.push("--description");
            args.push(desc);
        }
        if let Some(role) = input.role.as_deref() {
            args.push("--role");
            args.push(role);
        }
        self.run_json(&args).await.map(|_| ())
    }
}

/// Long-lived daemon registry holding all memory providers and their in-flight
/// sign-in flows, install/uninstall/connect jobs, and readiness caches.
pub(crate) struct MemoryProviderRegistry {
    nowledge: NowledgeMemoryProvider,
    everme: EverMeMemoryProvider,
    powercontext: PowerContextMemoryProvider,
}

impl MemoryProviderRegistry {
    pub(crate) fn production(data_dir: Option<&Path>, clock: Arc<dyn ClockPort>) -> Self {
        let home_dir = lody_env::home_dir();
        let pc_dir = data_dir.map(|d| d.join("powercontext")).or_else(|| {
            home_dir
                .as_ref()
                .map(|h| h.join(".lody").join("powercontext"))
        });

        let run_nmem: Arc<dyn MemoryCommandRunner> = Arc::new(SubprocessCommandRunner {
            command: "nmem".to_string(),
            timeout: NMEM_TIMEOUT,
            env_mode: RunnerEnvMode::Plain,
            home_dir: home_dir.clone(),
            work_dir: None,
        });
        let run_evercli: Arc<dyn MemoryCommandRunner> = Arc::new(SubprocessCommandRunner {
            command: "evercli".to_string(),
            timeout: EVERCLI_TIMEOUT,
            env_mode: RunnerEnvMode::EverMe,
            home_dir: home_dir.clone(),
            work_dir: None,
        });
        let run_npm: Arc<dyn MemoryCommandRunner> = Arc::new(SubprocessCommandRunner {
            command: "npm".to_string(),
            timeout: NPM_TIMEOUT,
            env_mode: RunnerEnvMode::EverMe,
            home_dir: home_dir.clone(),
            work_dir: None,
        });
        let run_pc: Arc<dyn MemoryCommandRunner> = Arc::new(SubprocessCommandRunner {
            command: "powercontext".to_string(),
            timeout: POWERCONTEXT_TIMEOUT,
            env_mode: RunnerEnvMode::PowerContext,
            home_dir: home_dir.clone(),
            work_dir: pc_dir.clone(),
        });
        let run_pc_setup: Arc<dyn MemoryCommandRunner> = Arc::new(SubprocessCommandRunner {
            command: "powercontext".to_string(),
            timeout: POWERCONTEXT_SETUP_TIMEOUT,
            env_mode: RunnerEnvMode::PowerContext,
            home_dir: home_dir.clone(),
            work_dir: pc_dir,
        });

        let home_for_node = home_dir.clone();
        let provision_node: ProvisionNodeFn = Arc::new(move || {
            let home = home_for_node.clone();
            Box::pin(async move {
                let home = home.ok_or_else(|| "Home directory is unavailable".to_string())?;
                let mirrors = lody_env::nodejs_mirror_urls();
                let shell = lody_env::shell_path().unwrap_or_default();
                ensure_everme_node(&home, &mirrors, &shell).await
            })
        });

        Self {
            nowledge: NowledgeMemoryProvider::new(run_nmem),
            everme: EverMeMemoryProvider::new(
                run_evercli,
                run_npm,
                provision_node,
                Arc::clone(&clock),
            ),
            powercontext: PowerContextMemoryProvider::new(run_pc, run_pc_setup, home_dir, clock),
        }
    }

    #[cfg(test)]
    pub(crate) fn with_providers(
        nowledge: NowledgeMemoryProvider,
        everme: EverMeMemoryProvider,
        powercontext: PowerContextMemoryProvider,
    ) -> Self {
        Self {
            nowledge,
            everme,
            powercontext,
        }
    }

    pub(crate) async fn handle_request(
        &self,
        raw_params: &Value,
        relayed: bool,
        host: Option<Arc<dyn MemoryProviderHost>>,
    ) -> Value {
        let response = self.handle_request_typed(raw_params, relayed, host).await;
        serde_json::to_value(response).unwrap_or_else(|_| {
            json!({
                "type": "machine/memory",
                "status": "error",
                "memories": [],
                "error": GENERIC_ERROR_MESSAGE
            })
        })
    }

    async fn handle_request_typed(
        &self,
        raw_params: &Value,
        relayed: bool,
        host: Option<Arc<dyn MemoryProviderHost>>,
    ) -> MemoryProviderResponse {
        if relayed
            && raw_params
                .get("providerId")
                .and_then(Value::as_str)
                .is_some_and(is_local_only_memory_provider)
        {
            return MemoryProviderResponse::error(LOCAL_ONLY_ERROR_MESSAGE);
        }
        let Ok(request) = serde_json::from_value::<MemoryProviderRequest>(raw_params.clone())
        else {
            return MemoryProviderResponse::error(GENERIC_ERROR_MESSAGE);
        };
        if request.validate().is_err() {
            return MemoryProviderResponse::error(GENERIC_ERROR_MESSAGE);
        }
        match self.dispatch(request, host).await {
            Ok(resp) => resp,
            Err(_) => MemoryProviderResponse::error(GENERIC_ERROR_MESSAGE),
        }
    }

    async fn settled_reply(
        &self,
        provider_id: &str,
        status: MemoryProviderStatus,
    ) -> Result<MemoryProviderResponse, String> {
        if status != MemoryProviderStatus::Ready {
            return Ok(MemoryProviderResponse::bare(status));
        }
        match provider_id {
            "nowledge-mem" => Ok(MemoryProviderResponse {
                kind: "machine/memory",
                status: MemoryProviderStatus::Ready,
                memories: self.nowledge.list().await?,
                agents: None,
                account: None,
                sign_in: None,
                install: None,
                uninstall: None,
                agents_job: None,
                error: None,
            }),
            "everme" => Ok(MemoryProviderResponse {
                kind: "machine/memory",
                status: MemoryProviderStatus::Ready,
                memories: Vec::new(),
                agents: Some(self.everme.agents().await?),
                account: self.everme.account(),
                sign_in: None,
                install: None,
                uninstall: None,
                agents_job: None,
                error: None,
            }),
            "powercontext" => Ok(MemoryProviderResponse {
                kind: "machine/memory",
                status: MemoryProviderStatus::Ready,
                memories: Vec::new(),
                agents: Some(self.powercontext.agents()),
                account: None,
                sign_in: None,
                install: None,
                uninstall: None,
                agents_job: None,
                error: None,
            }),
            _ => Err("Unsupported memory provider".to_string()),
        }
    }

    fn agents_job_reply(
        &self,
        provider_id: &str,
        snapshot: MemoryAgentsSnapshot,
    ) -> MemoryProviderResponse {
        let account = if provider_id == "everme" {
            self.everme.account()
        } else {
            None
        };
        if snapshot.job.status == MemoryAgentsJobStatus::Failed {
            MemoryProviderResponse {
                kind: "machine/memory",
                status: MemoryProviderStatus::Error,
                memories: Vec::new(),
                agents: None,
                account: None,
                sign_in: None,
                install: None,
                uninstall: None,
                agents_job: Some(snapshot.job),
                error: Some(GENERIC_ERROR_MESSAGE.to_string()),
            }
        } else {
            MemoryProviderResponse {
                kind: "machine/memory",
                status: MemoryProviderStatus::Ready,
                memories: Vec::new(),
                agents: snapshot.agents,
                account,
                sign_in: None,
                install: None,
                uninstall: None,
                agents_job: Some(snapshot.job),
                error: None,
            }
        }
    }

    async fn dispatch(
        &self,
        request: MemoryProviderRequest,
        host: Option<Arc<dyn MemoryProviderHost>>,
    ) -> Result<MemoryProviderResponse, String> {
        let pid = request.provider_id().to_string();
        if !matches!(pid.as_str(), "nowledge-mem" | "everme" | "powercontext") {
            return Err("Unsupported memory provider".to_string());
        }

        match request {
            MemoryProviderRequest::SignIn { .. } | MemoryProviderRequest::SignInPoll { .. } => {
                if pid != "everme" {
                    return Err("This memory provider does not sign in from Lody".to_string());
                }
                let sign_in = if matches!(request, MemoryProviderRequest::SignIn { .. }) {
                    self.everme.sign_in().await?
                } else {
                    self.everme.sign_in_poll().await?
                };
                let settled = if sign_in.status == MemorySignInStatus::Pending {
                    MemoryProviderStatus::NotRunning
                } else {
                    self.everme.probe().await
                };
                let mut reply = self.settled_reply(&pid, settled).await?;
                reply.sign_in = Some(sign_in);
                Ok(reply)
            }
            MemoryProviderRequest::Install { .. } | MemoryProviderRequest::InstallPoll { .. } => {
                if pid != "everme" {
                    return Err("This memory provider does not install from Lody".to_string());
                }
                let install = if matches!(request, MemoryProviderRequest::Install { .. }) {
                    self.everme.install().await?
                } else {
                    self.everme.install_poll()
                };
                let settled = self.everme.probe().await;
                let mut reply = self.settled_reply(&pid, settled).await?;
                reply.install = Some(install);
                Ok(reply)
            }
            MemoryProviderRequest::Uninstall { .. }
            | MemoryProviderRequest::UninstallPoll { .. } => {
                if pid != "everme" {
                    return Err("This memory provider does not uninstall from Lody".to_string());
                }
                let uninstall = if matches!(request, MemoryProviderRequest::Uninstall { .. }) {
                    self.everme.uninstall().await?
                } else {
                    self.everme.uninstall_poll()
                };
                let settled = self.everme.probe().await;
                let mut reply = self.settled_reply(&pid, settled).await?;
                reply.uninstall = Some(uninstall);
                Ok(reply)
            }
            MemoryProviderRequest::ConnectPoll { .. } => match pid.as_str() {
                "everme" => Ok(self.agents_job_reply(&pid, self.everme.connect_poll())),
                "powercontext" => Ok(self.agents_job_reply(&pid, self.powercontext.connect_poll())),
                _ => Err("This memory provider does not connect agents".to_string()),
            },
            other => {
                let fresh = matches!(
                    &other,
                    MemoryProviderRequest::List {
                        fresh: Some(true),
                        ..
                    }
                );
                let status = match pid.as_str() {
                    "nowledge-mem" => self.nowledge.probe().await,
                    "everme" => self.everme.probe().await,
                    "powercontext" => self.powercontext.probe(fresh).await,
                    other => {
                        lody_telemetry::tracing::error!(provider = %other, "unexpected memory provider id");
                        return Err(format!("Unknown memory provider: {other}"));
                    }
                };
                if status != MemoryProviderStatus::Ready {
                    return Ok(MemoryProviderResponse::bare(status));
                }
                match other {
                    MemoryProviderRequest::Connect { targets, .. } => match pid.as_str() {
                        "everme" => {
                            let snap = self.everme.connect(targets).await?;
                            Ok(self.agents_job_reply(&pid, snap))
                        }
                        "powercontext" => {
                            let snap = self.powercontext.connect(targets, host);
                            Ok(self.agents_job_reply(&pid, snap))
                        }
                        _ => Err("This memory provider does not connect agents".to_string()),
                    },
                    MemoryProviderRequest::Disconnect { targets, .. } => match pid.as_str() {
                        "everme" => {
                            let snap = self.everme.disconnect(targets).await?;
                            Ok(self.agents_job_reply(&pid, snap))
                        }
                        "powercontext" => {
                            let snap = self.powercontext.disconnect(targets, host);
                            Ok(self.agents_job_reply(&pid, snap))
                        }
                        _ => Err("This memory provider does not connect agents".to_string()),
                    },
                    MemoryProviderRequest::Create { input, .. } => {
                        if pid != "nowledge-mem" {
                            return Err("Provider does not support creating memories".to_string());
                        }
                        self.nowledge.create(&input).await?;
                        self.settled_reply(&pid, status).await
                    }
                    MemoryProviderRequest::Update { input, .. } => {
                        if pid != "nowledge-mem" {
                            return Err("Provider does not support updating memories".to_string());
                        }
                        self.nowledge.update(&input).await?;
                        self.settled_reply(&pid, status).await
                    }
                    MemoryProviderRequest::List { .. } => self.settled_reply(&pid, status).await,
                    _ => {
                        lody_telemetry::tracing::error!(provider = %pid, "unexpected memory provider request");
                        Err("Unsupported memory provider request".to_string())
                    }
                }
            }
        }
    }
}

pub(crate) type UnselectPiExtensionsFn = Arc<dyn Fn(&[String]) -> PortResult<()> + Send + Sync>;

/// Workspace-backed `MemoryProviderHost` that reads and unselects Pi extensions
/// from this machine's agent configs.
pub(crate) struct WorkspaceMemoryProviderHost {
    data_plane: Arc<dyn DataPlaneSyncPort>,
    workspace_id: WorkspaceId,
    machine_id: String,
    unselect_fn: UnselectPiExtensionsFn,
}

impl WorkspaceMemoryProviderHost {
    pub(crate) fn new(
        data_plane: Arc<dyn DataPlaneSyncPort>,
        workspace_id: WorkspaceId,
        machine_id: String,
        unselect_fn: UnselectPiExtensionsFn,
    ) -> Self {
        Self {
            data_plane,
            workspace_id,
            machine_id,
            unselect_fn,
        }
    }
}

impl MemoryProviderHost for WorkspaceMemoryProviderHost {
    fn pi_extension_selections(&self) -> PortResult<Vec<String>> {
        let configs = self
            .data_plane
            .list_machine_agent_configs(&self.workspace_id, &self.machine_id)?;
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        for cfg in configs {
            if cfg.get("agentType").and_then(Value::as_str) != Some("pi") {
                continue;
            }
            let Some(exts) = cfg
                .get("runtimeOverrides")
                .and_then(|o| o.get("piExtensions"))
                .and_then(Value::as_array)
            else {
                continue;
            };
            for ext in exts.iter().filter_map(Value::as_str) {
                if seen.insert(ext.to_string()) {
                    out.push(ext.to_string());
                }
            }
        }
        Ok(out)
    }

    fn unselect_pi_extensions(&self, paths: &[String]) -> PortResult<()> {
        (self.unselect_fn)(paths)
    }
}
