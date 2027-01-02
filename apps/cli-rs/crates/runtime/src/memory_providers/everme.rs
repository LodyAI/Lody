//! EverMe memory provider (`evercli` + `npm` + managed Node fallback).
//!
//! Mirrors `apps/cli/src/lib/everme-provider.ts`.

use super::{
    CommandExit, CommandResult, MemoryAgent, MemoryAgentIntegration, MemoryAgentNotice,
    MemoryAgentsJob, MemoryAgentsJobStatus, MemoryAgentsSnapshot, MemoryCommandRunner,
    MemoryInstall, MemoryInstallFailure, MemoryInstallStatus, MemoryInstallStep,
    MemoryProviderStatus, MemorySignIn, MemorySignInStatus, MemoryUninstall,
};
use lody_ports::ClockPort;
use parking_lot::Mutex;
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

struct EverMeAgentSpec {
    id: &'static str,
    display_name: &'static str,
    platform: &'static str,
    integration: MemoryAgentIntegration,
    aliases: &'static [&'static str],
}

const EVERME_AGENTS: &[EverMeAgentSpec] = &[
    EverMeAgentSpec {
        id: "claude",
        display_name: "Claude Code",
        platform: "claude-code",
        integration: MemoryAgentIntegration::Hook,
        aliases: &["claude-p"],
    },
    EverMeAgentSpec {
        id: "codex",
        display_name: "Codex",
        platform: "codex",
        integration: MemoryAgentIntegration::Hook,
        aliases: &[],
    },
    EverMeAgentSpec {
        id: "kimi",
        display_name: "Kimi Code",
        platform: "kimicode",
        integration: MemoryAgentIntegration::Mcp,
        aliases: &["kimi-code"],
    },
    EverMeAgentSpec {
        id: "opencode",
        display_name: "OpenCode",
        platform: "opencode",
        integration: MemoryAgentIntegration::Mcp,
        aliases: &["opencode-v2"],
    },
    EverMeAgentSpec {
        id: "minimax-code",
        display_name: "MiniMax Code",
        platform: "minimaxcode",
        integration: MemoryAgentIntegration::Hook,
        aliases: &["minimax"],
    },
    EverMeAgentSpec {
        id: "cursor",
        display_name: "Cursor",
        platform: "cursor",
        integration: MemoryAgentIntegration::Mcp,
        aliases: &[],
    },
    EverMeAgentSpec {
        id: "devin",
        display_name: "Devin",
        platform: "devin",
        integration: MemoryAgentIntegration::Mcp,
        aliases: &[],
    },
    EverMeAgentSpec {
        id: "pi",
        display_name: "Pi",
        platform: "pi",
        integration: MemoryAgentIntegration::Mcp,
        aliases: &[],
    },
    EverMeAgentSpec {
        id: "deepseek",
        display_name: "DeepSeek Harness",
        platform: "dsh",
        integration: MemoryAgentIntegration::Mcp,
        aliases: &[],
    },
];

const EVERME_SIGN_IN_FALLBACK_MS: u64 = 15 * 60 * 1_000;
const EVERME_PACKAGE: &str = "@everme/cli";

pub(crate) type ProvisionNodeFn =
    Arc<dyn Fn() -> Pin<Box<dyn Future<Output = Result<(), String>> + Send>> + Send + Sync>;

#[derive(Deserialize)]
struct EvercliAuthStatusEnvelope {
    ok: bool,
    #[serde(default)]
    data: Option<EvercliAuthStatusData>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EvercliAuthStatusData {
    account_id: String,
    #[serde(default)]
    email: Option<String>,
}

#[derive(Deserialize)]
struct EvercliSignInEnvelope {
    ok: bool,
    data: EvercliSignInData,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EvercliSignInData {
    status: String,
    #[serde(default)]
    user_code: Option<String>,
    #[serde(default)]
    verification_url: Option<String>,
    #[serde(default)]
    expires_in_sec: Option<u64>,
    #[serde(default)]
    device_code: Option<String>,
}

#[derive(Deserialize)]
struct EvercliErrorEnvelope {
    ok: bool,
    error: EvercliErrorDetail,
}

#[derive(Deserialize)]
struct EvercliErrorDetail {
    #[serde(rename = "type")]
    kind: String,
}

#[derive(Deserialize)]
struct EvercliPlatformsEnvelope {
    ok: bool,
    data: EvercliPlatformsData,
}

#[derive(Deserialize)]
struct EvercliPlatformsData {
    platforms: Vec<EvercliPlatform>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EvercliPlatform {
    platform: String,
    #[serde(default)]
    installed: Option<bool>,
    #[serde(default)]
    has_ever_me_entry: Option<bool>,
    #[serde(default)]
    registered_agent: Option<EvercliRegisteredAgent>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EvercliRegisteredAgent {
    #[serde(default)]
    connection_status: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ClaimKind {
    Install,
    Uninstall,
}

#[derive(Clone)]
struct SignInFlow {
    device_code: String,
    expires_at_ms: u64,
}

#[derive(Clone)]
struct InstallJob {
    running: bool,
    failed: bool,
    step: MemoryInstallStep,
    failure: Option<MemoryInstallFailure>,
}

#[derive(Clone)]
struct UninstallJob {
    running: bool,
    failed: bool,
    failure: Option<MemoryInstallFailure>,
}

#[derive(Clone)]
struct AgentJob {
    running: bool,
    failed: bool,
    agents: Option<Vec<MemoryAgent>>,
}

#[derive(Default)]
struct EverMeState {
    flow: Option<SignInFlow>,
    install_job: Option<InstallJob>,
    claiming: Option<ClaimKind>,
    uninstall_job: Option<UninstallJob>,
    account: Option<String>,
    agent_job: Option<AgentJob>,
    last_agents: Option<Vec<MemoryAgent>>,
}

impl EverMeState {
    fn uninstalling(&self) -> bool {
        self.claiming == Some(ClaimKind::Uninstall)
            || self.uninstall_job.as_ref().is_some_and(|j| j.running)
    }

    fn agents_snapshot(&self) -> MemoryAgentsSnapshot {
        let Some(job) = &self.agent_job else {
            return MemoryAgentsSnapshot {
                job: MemoryAgentsJob {
                    status: MemoryAgentsJobStatus::Failed,
                },
                agents: None,
            };
        };
        let status = if job.running {
            MemoryAgentsJobStatus::Running
        } else if job.failed {
            MemoryAgentsJobStatus::Failed
        } else {
            MemoryAgentsJobStatus::Done
        };
        let agents = job.agents.clone().or_else(|| self.last_agents.clone());
        MemoryAgentsSnapshot {
            job: MemoryAgentsJob { status },
            agents,
        }
    }
}

pub(crate) struct EverMeMemoryProvider {
    run: Arc<dyn MemoryCommandRunner>,
    run_install: Arc<dyn MemoryCommandRunner>,
    provision_node: ProvisionNodeFn,
    clock: Arc<dyn ClockPort>,
    state: Arc<Mutex<EverMeState>>,
}

fn resolve_agent(target: &str) -> Option<&'static EverMeAgentSpec> {
    EVERME_AGENTS
        .iter()
        .find(|entry| entry.id == target || entry.aliases.contains(&target))
}

fn is_web_page(value: Option<&str>) -> Option<String> {
    let raw = value?.trim();
    if raw.is_empty() {
        return None;
    }
    let parsed = url::Url::parse(raw).ok()?;
    matches!(parsed.scheme(), "https" | "http").then(|| raw.to_string())
}

fn is_spent_device_code(stdout: &str) -> bool {
    serde_json::from_str::<EvercliErrorEnvelope>(stdout)
        .ok()
        .is_some_and(|env| !env.ok && matches!(env.error.kind.as_str(), "auth" | "not_logged_in"))
}

fn has_word_token(haystack: &str, token: &str) -> bool {
    let bytes = haystack.as_bytes();
    let needle = token.as_bytes();
    if needle.is_empty() || bytes.len() < needle.len() {
        return false;
    }
    let is_word = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    let mut start = 0;
    while let Some(rel) = haystack[start..].find(token) {
        let idx = start + rel;
        let left_ok = idx == 0 || !is_word(bytes[idx - 1]);
        let right = idx + needle.len();
        let right_ok = right == bytes.len() || !is_word(bytes[right]);
        if left_ok && right_ok {
            return true;
        }
        start = idx + 1;
    }
    false
}

fn install_failure(result: &CommandResult) -> Option<MemoryInstallFailure> {
    if matches!(result.exit, CommandExit::NotFound) {
        return Some(MemoryInstallFailure::NpmMissing);
    }
    let combined = format!("{}\n{}", result.stderr, result.stdout);
    if has_word_token(&combined, "EACCES") || has_word_token(&combined, "EPERM") {
        return Some(MemoryInstallFailure::Permission);
    }
    None
}

fn describe_platform(row: Option<&EvercliPlatform>) -> Option<MemoryAgentNotice> {
    let Some(row) = row else {
        return Some(MemoryAgentNotice::AbsentOnMachine);
    };
    if row.has_ever_me_entry != Some(true) {
        return None;
    }
    if row
        .registered_agent
        .as_ref()
        .and_then(|r| r.connection_status.as_deref())
        == Some("disconnected")
    {
        Some(MemoryAgentNotice::CloudDisconnected)
    } else {
        None
    }
}

fn to_agents(
    rows: &HashMap<String, EvercliPlatform>,
    notes: &HashMap<String, MemoryAgentNotice>,
    mode: Option<bool>,
) -> Vec<MemoryAgent> {
    EVERME_AGENTS
        .iter()
        .map(|entry| {
            let row = rows.get(entry.platform);
            let connected = row.and_then(|r| r.has_ever_me_entry) == Some(true);
            let note = match mode {
                Some(want_connected) if want_connected == connected => None,
                _ => notes.get(entry.platform).copied(),
            };
            let notice = note.or_else(|| describe_platform(row));
            let aliases = if entry.aliases.is_empty() {
                None
            } else {
                Some(entry.aliases.iter().map(|s| (*s).to_string()).collect())
            };
            MemoryAgent {
                id: entry.id.to_string(),
                aliases,
                display_name: entry.display_name.to_string(),
                integration: entry.integration,
                supported: true,
                connectable: row.is_some(),
                connected,
                notice,
            }
        })
        .collect()
}

async fn fetch_inventory(
    run: &Arc<dyn MemoryCommandRunner>,
) -> Result<HashMap<String, EvercliPlatform>, String> {
    let result = run
        .run(&["plugin", "list", "--no-prompt", "--format", "json"])
        .await;
    if !matches!(result.exit, CommandExit::Ok) {
        return Err(
            "EverMe could not list its agents. Refresh its status and try again.".to_string(),
        );
    }
    let parsed: EvercliPlatformsEnvelope = serde_json::from_str(&result.stdout)
        .map_err(|_| "EverMe returned an unreadable agent inventory.".to_string())?;
    if !parsed.ok {
        return Err("EverMe rejected the agent inventory request.".to_string());
    }
    let mut map = HashMap::new();
    for entry in parsed.data.platforms {
        if !entry.platform.is_empty() {
            map.insert(entry.platform.clone(), entry);
        }
    }
    Ok(map)
}

async fn probe_inner(
    run: &Arc<dyn MemoryCommandRunner>,
    state: &Arc<Mutex<EverMeState>>,
) -> MemoryProviderStatus {
    let result = run
        .run(&["auth", "status", "--no-prompt", "--format", "json"])
        .await;
    if matches!(result.exit, CommandExit::NotFound) {
        state.lock().account = None;
        return MemoryProviderStatus::NotInstalled;
    }
    let Ok(parsed) = serde_json::from_str::<EvercliAuthStatusEnvelope>(&result.stdout) else {
        return MemoryProviderStatus::Error;
    };
    if let Some(data) = &parsed.data
        && (data.account_id.is_empty() || data.email.as_deref().is_some_and(str::is_empty))
    {
        return MemoryProviderStatus::Error;
    }
    let account = parsed
        .data
        .as_ref()
        .map(|d| d.email.clone().unwrap_or_else(|| d.account_id.clone()));
    state.lock().account = account;
    if parsed.ok && parsed.data.is_some() {
        MemoryProviderStatus::Ready
    } else {
        MemoryProviderStatus::NotRunning
    }
}

impl EverMeMemoryProvider {
    pub(crate) fn new(
        run: Arc<dyn MemoryCommandRunner>,
        run_install: Arc<dyn MemoryCommandRunner>,
        provision_node: ProvisionNodeFn,
        clock: Arc<dyn ClockPort>,
    ) -> Self {
        Self {
            run,
            run_install,
            provision_node,
            clock,
            state: Arc::new(Mutex::new(EverMeState::default())),
        }
    }

    pub(crate) fn account(&self) -> Option<String> {
        self.state.lock().account.clone()
    }

    pub(crate) async fn probe(&self) -> MemoryProviderStatus {
        probe_inner(&self.run, &self.state).await
    }

    pub(crate) async fn agents(&self) -> Result<Vec<MemoryAgent>, String> {
        let rows = fetch_inventory(&self.run).await?;
        let list = to_agents(&rows, &HashMap::new(), None);
        self.state.lock().last_agents = Some(list.clone());
        Ok(list)
    }

    pub(crate) async fn connect(
        &self,
        targets: Vec<String>,
    ) -> Result<MemoryAgentsSnapshot, String> {
        self.start_agent_job(targets, true)
    }

    pub(crate) async fn disconnect(
        &self,
        targets: Vec<String>,
    ) -> Result<MemoryAgentsSnapshot, String> {
        self.start_agent_job(targets, false)
    }

    pub(crate) fn connect_poll(&self) -> MemoryAgentsSnapshot {
        self.state.lock().agents_snapshot()
    }

    fn start_agent_job(
        &self,
        targets: Vec<String>,
        install_mode: bool,
    ) -> Result<MemoryAgentsSnapshot, String> {
        let snapshot = {
            let mut guard = self.state.lock();
            if guard.agent_job.as_ref().is_some_and(|j| j.running) {
                return Ok(guard.agents_snapshot());
            }
            if guard.uninstalling() {
                return Err("EverMe is being uninstalled on this machine.".to_string());
            }
            guard.agent_job = Some(AgentJob {
                running: true,
                failed: false,
                agents: None,
            });
            guard.agents_snapshot()
        };

        let run = Arc::clone(&self.run);
        let state = Arc::clone(&self.state);
        lody_task_scope::spawn_named("runtime.everme_apply_targets", async move {
            let outcome = apply_agent_targets(&run, &targets, install_mode).await;
            let mut guard = state.lock();
            match outcome {
                Ok(agents) => {
                    guard.last_agents = Some(agents.clone());
                    if let Some(job) = guard.agent_job.as_mut() {
                        job.agents = Some(agents);
                        job.running = false;
                    }
                }
                Err(_) => {
                    if let Some(job) = guard.agent_job.as_mut() {
                        job.failed = true;
                        job.running = false;
                    }
                }
            }
        });
        Ok(snapshot)
    }

    pub(crate) async fn sign_in(&self) -> Result<MemorySignIn, String> {
        let before = self.probe().await;
        if before == MemoryProviderStatus::Ready {
            return Ok(MemorySignIn {
                status: MemorySignInStatus::Approved,
                verification_url: None,
                user_code: None,
                expires_in_sec: None,
            });
        }
        if before == MemoryProviderStatus::Error {
            return Err(
                "EverMe could not be read on this machine. Refresh its status and retry."
                    .to_string(),
            );
        }
        let result = self
            .run
            .run(&[
                "auth",
                "login",
                "--no-wait",
                "--no-prompt",
                "--format",
                "json",
            ])
            .await;
        if !matches!(result.exit, CommandExit::Ok) {
            return Err(
                "EverMe could not start a sign-in. Check EverCLI and try again.".to_string(),
            );
        }
        let parsed: EvercliSignInEnvelope = serde_json::from_str(&result.stdout)
            .map_err(|_| "EverMe returned an unreadable sign-in payload.".to_string())?;
        if !parsed.ok || parsed.data.status != "pending" {
            return Err("EverMe did not return a page to approve the sign-in on.".to_string());
        }
        let device_code = parsed
            .data
            .device_code
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "EverMe did not return a device code.".to_string())?;
        let verification_url = is_web_page(parsed.data.verification_url.as_deref())
            .ok_or_else(|| "EverMe did not return a page to approve the sign-in on.".to_string())?;
        let expires_in_sec = parsed.data.expires_in_sec.filter(|v| *v > 0);
        let ttl_ms = expires_in_sec
            .map(|s| s.saturating_mul(1_000))
            .unwrap_or(EVERME_SIGN_IN_FALLBACK_MS);
        let now_ms = self.clock.now_epoch_ms().as_u64();
        self.state.lock().flow = Some(SignInFlow {
            device_code,
            expires_at_ms: now_ms.saturating_add(ttl_ms),
        });
        Ok(MemorySignIn {
            status: MemorySignInStatus::Pending,
            verification_url: Some(verification_url),
            user_code: parsed.data.user_code.filter(|s| !s.is_empty()),
            expires_in_sec,
        })
    }

    pub(crate) async fn sign_in_poll(&self) -> Result<MemorySignIn, String> {
        let code = {
            let mut guard = self.state.lock();
            let Some(flow) = guard.flow.as_ref() else {
                return Ok(MemorySignIn::expired());
            };
            if self.clock.now_epoch_ms().as_u64() > flow.expires_at_ms {
                guard.flow = None;
                return Ok(MemorySignIn::expired());
            }
            flow.device_code.clone()
        };
        let result = self
            .run
            .run(&[
                "auth",
                "login",
                "--device-code",
                &code,
                "--no-prompt",
                "--format",
                "json",
            ])
            .await;
        if !matches!(result.exit, CommandExit::Ok) {
            if !is_spent_device_code(&result.stdout) {
                return Ok(MemorySignIn::pending_minimal());
            }
            self.state.lock().flow = None;
            return Ok(MemorySignIn::expired());
        }
        let parsed: EvercliSignInEnvelope = serde_json::from_str(&result.stdout)
            .map_err(|_| "EverMe returned an unreadable sign-in poll payload.".to_string())?;
        if !parsed.ok || parsed.data.status.is_empty() {
            return Err("EverMe returned an invalid sign-in poll payload.".to_string());
        }
        if parsed.data.status == "pending" {
            return Ok(MemorySignIn::pending_minimal());
        }
        self.state.lock().flow = None;
        Ok(if parsed.data.status == "approved" {
            MemorySignIn::approved()
        } else {
            MemorySignIn::expired()
        })
    }

    pub(crate) async fn install(&self) -> Result<MemoryInstall, String> {
        {
            let mut guard = self.state.lock();
            if let Some(job) = &guard.install_job
                && job.running
            {
                return Ok(MemoryInstall {
                    status: MemoryInstallStatus::Running,
                    step: Some(job.step),
                    failure: None,
                });
            }
            if guard.claiming == Some(ClaimKind::Install) {
                return Ok(MemoryInstall {
                    status: MemoryInstallStatus::Running,
                    step: None,
                    failure: None,
                });
            }
            if guard.uninstalling() {
                return Err("EverMe is being uninstalled on this machine.".to_string());
            }
            guard.claiming = Some(ClaimKind::Install);
        }

        let before = self.probe().await;
        {
            let mut guard = self.state.lock();
            guard.claiming = None;
            if before != MemoryProviderStatus::NotInstalled && before != MemoryProviderStatus::Error
            {
                return Ok(MemoryInstall {
                    status: MemoryInstallStatus::Done,
                    step: None,
                    failure: None,
                });
            }
            guard.install_job = Some(InstallJob {
                running: true,
                failed: false,
                step: MemoryInstallStep::Provider,
                failure: None,
            });
        }

        let run_install = Arc::clone(&self.run_install);
        let provision_node = Arc::clone(&self.provision_node);
        let state = Arc::clone(&self.state);
        lody_task_scope::spawn_named("runtime.everme_install", async move {
            let args = ["install", "--global", EVERME_PACKAGE];
            let mut result = run_install.run(&args).await;
            let mut failure = if matches!(result.exit, CommandExit::Ok) {
                None
            } else {
                install_failure(&result)
            };
            if failure.is_some() {
                if let Some(job) = state.lock().install_job.as_mut() {
                    job.step = MemoryInstallStep::Runtime;
                }
                let provisioned = (provision_node)().await.is_ok();
                if let Some(job) = state.lock().install_job.as_mut() {
                    job.step = MemoryInstallStep::Provider;
                }
                if provisioned {
                    result = run_install.run(&args).await;
                    failure = if matches!(result.exit, CommandExit::Ok) {
                        None
                    } else {
                        install_failure(&result)
                    };
                }
            }
            let failed = !matches!(result.exit, CommandExit::Ok);
            let mut guard = state.lock();
            if let Some(job) = guard.install_job.as_mut() {
                job.failed = failed;
                if failed {
                    job.failure = failure;
                }
                job.running = false;
            }
        });

        Ok(MemoryInstall {
            status: MemoryInstallStatus::Running,
            step: Some(MemoryInstallStep::Provider),
            failure: None,
        })
    }

    pub(crate) fn install_poll(&self) -> MemoryInstall {
        let guard = self.state.lock();
        if guard.claiming == Some(ClaimKind::Install) {
            return MemoryInstall {
                status: MemoryInstallStatus::Running,
                step: None,
                failure: None,
            };
        }
        let Some(job) = &guard.install_job else {
            return MemoryInstall {
                status: MemoryInstallStatus::Failed,
                step: None,
                failure: None,
            };
        };
        if job.running {
            return MemoryInstall {
                status: MemoryInstallStatus::Running,
                step: Some(job.step),
                failure: None,
            };
        }
        if !job.failed {
            return MemoryInstall {
                status: MemoryInstallStatus::Done,
                step: None,
                failure: None,
            };
        }
        MemoryInstall {
            status: MemoryInstallStatus::Failed,
            step: None,
            failure: job.failure,
        }
    }

    pub(crate) async fn uninstall(&self) -> Result<MemoryUninstall, String> {
        {
            let mut guard = self.state.lock();
            if guard.uninstalling() {
                return Ok(MemoryUninstall {
                    status: MemoryInstallStatus::Running,
                    failure: None,
                });
            }
            if guard.claiming.is_some()
                || guard.install_job.as_ref().is_some_and(|j| j.running)
                || guard.agent_job.as_ref().is_some_and(|j| j.running)
            {
                return Err(
                    "EverMe is busy on this machine. Wait for it to finish, then retry."
                        .to_string(),
                );
            }
            guard.claiming = Some(ClaimKind::Uninstall);
        }

        let before = self.probe().await;
        {
            let mut guard = self.state.lock();
            guard.claiming = None;
            if before == MemoryProviderStatus::NotInstalled {
                return Ok(MemoryUninstall {
                    status: MemoryInstallStatus::Done,
                    failure: None,
                });
            }
            guard.uninstall_job = Some(UninstallJob {
                running: true,
                failed: false,
                failure: None,
            });
        }

        let run = Arc::clone(&self.run);
        let run_install = Arc::clone(&self.run_install);
        let state = Arc::clone(&self.state);
        lody_task_scope::spawn_named("runtime.everme_uninstall", async move {
            let result = run_install
                .run(&["uninstall", "--global", EVERME_PACKAGE])
                .await;
            if !matches!(result.exit, CommandExit::Ok) {
                let failure = install_failure(&result);
                let mut guard = state.lock();
                if let Some(job) = guard.uninstall_job.as_mut() {
                    job.failed = true;
                    job.failure = failure;
                    job.running = false;
                }
                return;
            }
            let gone = probe_inner(&run, &state).await == MemoryProviderStatus::NotInstalled;
            let mut guard = state.lock();
            if let Some(job) = guard.uninstall_job.as_mut() {
                job.failed = !gone;
                job.running = false;
            }
            if gone {
                guard.flow = None;
                guard.last_agents = None;
            }
        });

        Ok(MemoryUninstall {
            status: MemoryInstallStatus::Running,
            failure: None,
        })
    }

    pub(crate) fn uninstall_poll(&self) -> MemoryUninstall {
        let guard = self.state.lock();
        if guard.claiming == Some(ClaimKind::Uninstall) {
            return MemoryUninstall {
                status: MemoryInstallStatus::Running,
                failure: None,
            };
        }
        let Some(job) = &guard.uninstall_job else {
            return MemoryUninstall {
                status: MemoryInstallStatus::Failed,
                failure: None,
            };
        };
        if job.running {
            return MemoryUninstall {
                status: MemoryInstallStatus::Running,
                failure: None,
            };
        }
        if !job.failed {
            return MemoryUninstall {
                status: MemoryInstallStatus::Done,
                failure: None,
            };
        }
        MemoryUninstall {
            status: MemoryInstallStatus::Failed,
            failure: job.failure,
        }
    }
}

async fn apply_agent_targets(
    run: &Arc<dyn MemoryCommandRunner>,
    targets: &[String],
    install_mode: bool,
) -> Result<Vec<MemoryAgent>, String> {
    let rows = fetch_inventory(run).await?;
    let mut notes = HashMap::new();
    let mut handled = HashSet::new();
    let mut attempted = false;

    for target in targets {
        let Some(entry) = resolve_agent(target) else {
            continue;
        };
        if !handled.insert(entry.platform) {
            continue;
        }
        let Some(row) = rows.get(entry.platform) else {
            continue;
        };
        let connected = row.has_ever_me_entry == Some(true);
        if install_mode == connected {
            continue;
        }
        let mut args: Vec<&str> = if install_mode {
            vec![
                "plugin",
                "install",
                entry.platform,
                "--no-prompt",
                "--format",
                "json",
            ]
        } else {
            vec![
                "plugin",
                "uninstall",
                entry.platform,
                "--yes",
                "--no-prompt",
                "--format",
                "json",
            ]
        };
        if install_mode && row.installed != Some(true) {
            args.push("--force");
        }
        attempted = true;
        let result = run.run(&args).await;
        if !matches!(result.exit, CommandExit::Ok) {
            notes.insert(
                entry.platform.to_string(),
                if install_mode {
                    MemoryAgentNotice::ConnectFailed
                } else {
                    MemoryAgentNotice::DisconnectFailed
                },
            );
        }
    }

    let final_rows = if attempted {
        fetch_inventory(run).await?
    } else {
        rows
    };
    Ok(to_agents(&final_rows, &notes, Some(install_mode)))
}
