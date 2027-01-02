//! PowerContext memory provider (`powercontext doctor` + `powercontext setup`).
//!
//! Mirrors `apps/cli/src/lib/powercontext-provider.ts`.

use super::{
    CommandExit, MemoryAgent, MemoryAgentIntegration, MemoryAgentNotice, MemoryAgentsJob,
    MemoryAgentsJobStatus, MemoryAgentsSnapshot, MemoryCommandRunner, MemoryProviderHost,
    MemoryProviderStatus,
};
use lody_ports::ClockPort;
use parking_lot::Mutex;
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

struct PowerContextAgentSpec {
    id: &'static str,
    display_name: &'static str,
    host: &'static str,
    integration: MemoryAgentIntegration,
    aliases: &'static [&'static str],
    command: &'static str,
    registration: &'static str,
    unsaved: Option<(&'static str, &'static [&'static str])>,
    reminder: Option<MemoryAgentNotice>,
    selected_extensions: bool,
}

const POWERCONTEXT_AGENTS: &[PowerContextAgentSpec] = &[
    PowerContextAgentSpec {
        id: "claude",
        display_name: "Claude Code",
        host: "claude-code",
        integration: MemoryAgentIntegration::Hook,
        aliases: &["claude-p"],
        command: "claude_code",
        registration: "plugin",
        unsaved: None,
        reminder: None,
        selected_extensions: false,
    },
    PowerContextAgentSpec {
        id: "codex",
        display_name: "Codex",
        host: "codex",
        integration: MemoryAgentIntegration::Mcp,
        aliases: &[],
        command: "codex",
        registration: "plugin",
        unsaved: None,
        reminder: None,
        selected_extensions: false,
    },
    PowerContextAgentSpec {
        id: "kimi",
        display_name: "Kimi Code",
        host: "kimi-code",
        integration: MemoryAgentIntegration::Hook,
        aliases: &["kimi-code"],
        command: "kimi_code",
        registration: "plugin",
        unsaved: Some(("configuration", &["--workspace-scope"])),
        reminder: None,
        selected_extensions: false,
    },
    PowerContextAgentSpec {
        id: "opencode",
        display_name: "OpenCode",
        host: "opencode",
        integration: MemoryAgentIntegration::Hook,
        aliases: &[],
        command: "opencode",
        registration: "plugin",
        unsaved: None,
        reminder: None,
        selected_extensions: false,
    },
    PowerContextAgentSpec {
        id: "pi",
        display_name: "Pi",
        host: "pi",
        integration: MemoryAgentIntegration::Hook,
        aliases: &[],
        command: "pi",
        registration: "package",
        unsaved: None,
        reminder: Some(MemoryAgentNotice::SelectExtension),
        selected_extensions: true,
    },
];

const ALL_HOSTS: &[&str] = &["claude-code", "codex", "kimi-code", "opencode", "pi"];
const READY_TTL_MS: u64 = 5 * 60 * 1_000;
const UNREADY_TTL_MS: u64 = 60 * 1_000;

#[derive(Deserialize)]
struct DoctorEnvelope {
    hosts: HashMap<String, DoctorHostRow>,
}

#[derive(Clone, Deserialize)]
struct DoctorHostRow {
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    checks: Option<HashMap<String, DoctorCheck>>,
}

#[derive(Clone, Deserialize)]
struct DoctorCheck {
    status: String,
}

#[derive(Clone)]
struct CachedProbe {
    at_ms: u64,
    status: MemoryProviderStatus,
}

#[derive(Clone)]
struct AgentJob {
    running: bool,
    failed: bool,
    agents: Option<Vec<MemoryAgent>>,
}

#[derive(Default)]
struct PowerContextState {
    rows: HashMap<String, Option<DoctorHostRow>>,
    cached: Option<CachedProbe>,
    reread_during: HashSet<String>,
    reading: Option<tokio::sync::watch::Receiver<Option<MemoryProviderStatus>>>,
    agent_job: Option<AgentJob>,
    last_agents: Option<Vec<MemoryAgent>>,
}

impl PowerContextState {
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

pub(crate) struct PowerContextMemoryProvider {
    run: Arc<dyn MemoryCommandRunner>,
    run_setup: Arc<dyn MemoryCommandRunner>,
    home_dir: Option<PathBuf>,
    clock: Arc<dyn ClockPort>,
    state: Arc<Mutex<PowerContextState>>,
}

fn resolve_agent(target: &str) -> Option<&'static PowerContextAgentSpec> {
    POWERCONTEXT_AGENTS
        .iter()
        .find(|entry| entry.id == target || entry.aliases.contains(&target))
}

fn check_passed(checks: Option<&HashMap<String, DoctorCheck>>, name: &str) -> bool {
    checks
        .and_then(|map| map.get(name))
        .is_some_and(|c| matches!(c.status.as_str(), "ok" | "degraded"))
}

fn check_failed(checks: Option<&HashMap<String, DoctorCheck>>, name: &str) -> bool {
    checks
        .and_then(|map| map.get(name))
        .is_some_and(|c| c.status == "failed")
}

fn extension_exists(selection: &str, home: Option<&Path>) -> bool {
    let trimmed = selection.trim();
    if trimmed.is_empty() {
        return false;
    }
    let resolved = if trimmed == "~" {
        home.map(Path::to_path_buf)
    } else if let Some(rest) = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix("~\\"))
    {
        home.map(|h| h.join(rest))
    } else {
        Some(PathBuf::from(trimmed))
    };
    resolved.is_some_and(|p| p.exists())
}

fn is_outdated_remove_error(exit: CommandExit, stderr: &str) -> bool {
    if !matches!(exit, CommandExit::Code(2)) {
        return false;
    }
    let needle = "No such option: --remove";
    let Some(idx) = stderr.find(needle) else {
        return false;
    };
    let after = idx + needle.len();
    stderr
        .as_bytes()
        .get(after)
        .is_none_or(|b| !(b.is_ascii_alphanumeric() || *b == b'_'))
}

async fn run_doctor(
    run: &Arc<dyn MemoryCommandRunner>,
    hosts: &[&str],
) -> Result<Option<HashMap<String, Option<DoctorHostRow>>>, String> {
    let mut args = Vec::with_capacity(hosts.len() + 2);
    args.push("doctor");
    args.extend_from_slice(hosts);
    args.push("--json");
    let result = run.run(&args).await;
    if matches!(result.exit, CommandExit::NotFound) {
        return Ok(None);
    }
    let parsed: DoctorEnvelope = serde_json::from_str(&result.stdout)
        .map_err(|_| "PowerContext doctor returned unreadable JSON.".to_string())?;
    let mut map = HashMap::new();
    for host in hosts {
        map.insert((*host).to_string(), parsed.hosts.get(*host).cloned());
    }
    Ok(Some(map))
}

fn to_agents(
    rows: &HashMap<String, Option<DoctorHostRow>>,
    notes: &HashMap<String, MemoryAgentNotice>,
    mode: Option<bool>,
) -> Vec<MemoryAgent> {
    POWERCONTEXT_AGENTS
        .iter()
        .map(|entry| {
            let row = rows.get(entry.host).and_then(|r| r.as_ref());
            let checks = row.and_then(|r| r.checks.as_ref());
            let connected = check_passed(checks, entry.registration);
            let note = match mode {
                Some(want_connected) if want_connected == connected => None,
                _ => notes.get(entry.host).copied(),
            };
            let notice = note.or_else(|| {
                if check_failed(checks, entry.command) {
                    Some(MemoryAgentNotice::AbsentOnMachine)
                } else if !connected {
                    None
                } else if row.and_then(|r| r.status.as_deref()) == Some("failed") {
                    Some(MemoryAgentNotice::CheckFailed)
                } else {
                    entry.reminder
                }
            });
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
                connectable: check_passed(checks, entry.command),
                connected,
                notice,
            }
        })
        .collect()
}

impl PowerContextMemoryProvider {
    pub(crate) fn new(
        run: Arc<dyn MemoryCommandRunner>,
        run_setup: Arc<dyn MemoryCommandRunner>,
        home_dir: Option<PathBuf>,
        clock: Arc<dyn ClockPort>,
    ) -> Self {
        Self {
            run,
            run_setup,
            home_dir,
            clock,
            state: Arc::new(Mutex::new(PowerContextState::default())),
        }
    }

    pub(crate) async fn probe(&self, fresh: bool) -> MemoryProviderStatus {
        let now_ms = self.clock.now_epoch_ms().as_u64();
        let existing_rx = {
            let mut guard = self.state.lock();
            if !fresh && let Some(cached) = &guard.cached {
                let ttl_ms = if cached.status == MemoryProviderStatus::Ready {
                    READY_TTL_MS
                } else {
                    UNREADY_TTL_MS
                };
                if now_ms.saturating_sub(cached.at_ms) < ttl_ms {
                    return cached.status;
                }
            }
            if let Some(rx) = &guard.reading {
                Some(rx.clone())
            } else {
                let (tx, rx) = tokio::sync::watch::channel(None);
                guard.reading = Some(rx);
                guard.reread_during.clear();
                let run = Arc::clone(&self.run);
                let state = Arc::clone(&self.state);
                let clock = Arc::clone(&self.clock);
                lody_task_scope::spawn_named("runtime.powercontext_doctor", async move {
                    let status = match run_doctor(&run, ALL_HOSTS).await {
                        Err(_) => MemoryProviderStatus::Error,
                        Ok(None) => MemoryProviderStatus::NotInstalled,
                        Ok(Some(fresh_rows)) => {
                            let is_ready = fresh_rows.values().any(|row| {
                                let checks = row.as_ref().and_then(|r| r.checks.as_ref());
                                check_passed(checks, "server_liveness")
                                    || check_passed(checks, "server")
                            });
                            let mut g = state.lock();
                            for (host, row) in fresh_rows {
                                if !g.reread_during.contains(&host) {
                                    g.rows.insert(host, row);
                                }
                            }
                            if is_ready {
                                MemoryProviderStatus::Ready
                            } else {
                                MemoryProviderStatus::NotRunning
                            }
                        }
                    };
                    let mut g = state.lock();
                    g.cached = if status == MemoryProviderStatus::NotInstalled {
                        None
                    } else {
                        Some(CachedProbe {
                            at_ms: clock.now_epoch_ms().as_u64(),
                            status,
                        })
                    };
                    g.reading = None;
                    tx.send_replace(Some(status));
                });
                None
            }
        };

        let mut rx = match existing_rx {
            Some(rx) => rx,
            None => {
                let guard = self.state.lock();
                if let Some(rx) = &guard.reading {
                    rx.clone()
                } else if let Some(cached) = &guard.cached {
                    return cached.status;
                } else {
                    return MemoryProviderStatus::NotInstalled;
                }
            }
        };
        loop {
            if let Some(status) = *rx.borrow() {
                return status;
            }
            if rx.changed().await.is_err() {
                return self
                    .state
                    .lock()
                    .cached
                    .as_ref()
                    .map(|c| c.status)
                    .unwrap_or(MemoryProviderStatus::Error);
            }
        }
    }

    pub(crate) fn agents(&self) -> Vec<MemoryAgent> {
        let mut guard = self.state.lock();
        let list = to_agents(&guard.rows, &HashMap::new(), None);
        guard.last_agents = Some(list.clone());
        list
    }

    pub(crate) fn connect(
        &self,
        targets: Vec<String>,
        host: Option<Arc<dyn MemoryProviderHost>>,
    ) -> MemoryAgentsSnapshot {
        self.start_agent_job(targets, true, host)
    }

    pub(crate) fn disconnect(
        &self,
        targets: Vec<String>,
        host: Option<Arc<dyn MemoryProviderHost>>,
    ) -> MemoryAgentsSnapshot {
        self.start_agent_job(targets, false, host)
    }

    pub(crate) fn connect_poll(&self) -> MemoryAgentsSnapshot {
        self.state.lock().agents_snapshot()
    }

    fn start_agent_job(
        &self,
        targets: Vec<String>,
        connect_mode: bool,
        host: Option<Arc<dyn MemoryProviderHost>>,
    ) -> MemoryAgentsSnapshot {
        let snapshot = {
            let mut guard = self.state.lock();
            if guard.agent_job.as_ref().is_some_and(|j| j.running) {
                return guard.agents_snapshot();
            }
            guard.agent_job = Some(AgentJob {
                running: true,
                failed: false,
                agents: None,
            });
            guard.agents_snapshot()
        };

        let run = Arc::clone(&self.run);
        let run_setup = Arc::clone(&self.run_setup);
        let home_dir = self.home_dir.clone();
        let state = Arc::clone(&self.state);
        lody_task_scope::spawn_named("runtime.powercontext_apply_targets", async move {
            let outcome = apply_powercontext_targets(
                &run,
                &run_setup,
                home_dir.as_deref(),
                &state,
                &targets,
                connect_mode,
                host.as_deref(),
            )
            .await;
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
        snapshot
    }
}

async fn apply_powercontext_targets(
    run: &Arc<dyn MemoryCommandRunner>,
    run_setup: &Arc<dyn MemoryCommandRunner>,
    home_dir: Option<&Path>,
    state: &Arc<Mutex<PowerContextState>>,
    targets: &[String],
    connect_mode: bool,
    host: Option<&dyn MemoryProviderHost>,
) -> Result<Vec<MemoryAgent>, String> {
    let mut notes = HashMap::new();
    let mut attempted: Vec<&'static str> = Vec::new();
    let mut attempted_set = HashSet::new();

    for target in targets {
        let Some(entry) = resolve_agent(target) else {
            continue;
        };
        if attempted_set.contains(entry.host) {
            continue;
        }
        let mut checks = state
            .lock()
            .rows
            .get(entry.host)
            .and_then(|r| r.as_ref())
            .and_then(|r| r.checks.clone());

        let is_unsaved = |c: Option<&HashMap<String, DoctorCheck>>| {
            connect_mode
                && entry
                    .unsaved
                    .is_some_and(|(check_name, _)| check_failed(c, check_name))
        };

        if is_unsaved(checks.as_ref()) {
            match run_doctor(run, &[entry.host]).await {
                Ok(fresh) => {
                    let row = fresh.and_then(|mut m| m.remove(entry.host)).flatten();
                    checks = row.as_ref().and_then(|r| r.checks.clone());
                    let mut g = state.lock();
                    g.rows.insert(entry.host.to_string(), row);
                    g.reread_during.insert(entry.host.to_string());
                }
                Err(_) => {
                    notes.insert(entry.host.to_string(), MemoryAgentNotice::ConnectFailed);
                    continue;
                }
            }
        }

        if !check_passed(checks.as_ref(), entry.command)
            || connect_mode == check_passed(checks.as_ref(), entry.registration)
        {
            continue;
        }

        attempted_set.insert(entry.host);
        attempted.push(entry.host);
        let unsaved_now = is_unsaved(checks.as_ref());

        let selected: Vec<String> = if !connect_mode && entry.selected_extensions {
            if let Some(h) = host {
                h.pi_extension_selections()
                    .unwrap_or_default()
                    .into_iter()
                    .filter(|p| extension_exists(p, home_dir))
                    .collect()
            } else {
                Vec::new()
            }
        } else {
            Vec::new()
        };

        let mut args: Vec<&str> = if connect_mode {
            let mut a = vec!["setup", entry.host, "--json"];
            if unsaved_now && let Some((_, extra)) = entry.unsaved {
                a.extend_from_slice(extra);
            }
            a
        } else {
            vec!["setup", entry.host, "--remove", "--json"]
        };
        let result = run_setup.run(&args).await;
        args.clear();

        let removed: Vec<String> = selected
            .into_iter()
            .filter(|p| !extension_exists(p, home_dir))
            .collect();
        if !removed.is_empty()
            && let Some(h) = host
            && let Err(err) = h.unselect_pi_extensions(&removed)
        {
            state.lock().cached = None;
            return Err(err.message().to_string());
        }

        if !matches!(result.exit, CommandExit::Ok) {
            let notice = if !connect_mode && is_outdated_remove_error(result.exit, &result.stderr) {
                MemoryAgentNotice::ProviderOutdated
            } else if connect_mode {
                MemoryAgentNotice::ConnectFailed
            } else {
                MemoryAgentNotice::DisconnectFailed
            };
            notes.insert(entry.host.to_string(), notice);
        }
    }

    if !attempted.is_empty() {
        let fresh = match run_doctor(run, &attempted).await {
            Ok(Some(rows)) => rows,
            Ok(None) => {
                state.lock().cached = None;
                HashMap::new()
            }
            Err(err) => {
                state.lock().cached = None;
                return Err(err);
            }
        };
        let mut g = state.lock();
        for (h, row) in fresh {
            g.rows.insert(h.clone(), row);
            g.reread_during.insert(h);
        }
    }

    let g = state.lock();
    Ok(to_agents(&g.rows, &notes, Some(connect_mode)))
}
