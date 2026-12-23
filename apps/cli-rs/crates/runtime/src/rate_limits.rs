//! Provider rate-limit refresh (`machine/provider-rate-limits-refresh`).
//!
//! Queries quota on an isolated ACP child process per provider and writes each
//! window to `${ws}:mf:${machineId}` under `["rateLimit", configId, agentType, limitId]`.
//! No global lock is held across provider calls so a slow or failing provider
//! never blocks other providers or sessions.

use crate::{DaemonRuntime, parse_agent_config_record};
use lody_ports::{
    DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort, PortError, PortErrorKind, PortResult,
    VerifiedPrincipal, WorkspaceId,
};
use parking_lot::Mutex;
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::Arc;

pub(crate) type ProviderQuotaRevisions = Arc<Mutex<BTreeMap<(WorkspaceId, String), u64>>>;

const BUILTIN_RATE_LIMIT_CLI_TYPES: &[&str] = &[
    "claude",
    "codex",
    "antigravity",
    "deepseek-harness",
    "grok",
    "pi",
    "kimi",
    "devin",
    "bub",
    "dimcode",
    "minimax",
];

fn write_rate_limits_if_changed(
    dp: &dyn DataPlaneSyncPort,
    push_sink: Option<&Arc<dyn DataPlanePushSink>>,
    workspace_id: &WorkspaceId,
    machine_id: &str,
    config_id: Option<&str>,
    agent_type: &str,
    limits: &[Value],
) -> PortResult<bool> {
    if limits.is_empty() {
        return Ok(false);
    }
    let config_id = config_id.map(str::trim).filter(|s| !s.is_empty());
    if config_id.is_none() && !BUILTIN_RATE_LIMIT_CLI_TYPES.contains(&agent_type) {
        return Ok(false);
    }
    let machine_flock = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{machine_id}", workspace_id.0),
    };
    let mut changed_rows: Vec<(Vec<String>, &Value)> = Vec::new();
    for limit in limits {
        if !limit.is_object() {
            continue;
        }
        let limit_id = limit
            .get("limitId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(agent_type);
        let key: Vec<String> = match config_id {
            Some(cid) => vec![
                "rateLimit".to_string(),
                cid.to_string(),
                agent_type.to_string(),
                limit_id.to_string(),
            ],
            None => vec![
                "rateLimit".to_string(),
                agent_type.to_string(),
                limit_id.to_string(),
            ],
        };
        let key_refs: Vec<&str> = key.iter().map(String::as_str).collect();
        let existing = dp
            .flock_get_value(workspace_id, &machine_flock, &key_refs)
            .ok()
            .flatten();
        if existing.as_ref() == Some(limit) {
            continue;
        }
        changed_rows.push((key, limit));
    }
    if changed_rows.is_empty() {
        return Ok(false);
    }
    let key_slices: Vec<Vec<&str>> = changed_rows
        .iter()
        .map(|(k, _)| k.iter().map(String::as_str).collect())
        .collect();
    let batch: Vec<(&[&str], &Value)> = key_slices
        .iter()
        .zip(changed_rows.iter())
        .map(|(k, (_, v))| (&k[..], *v))
        .collect();
    dp.flock_put_batch(workspace_id, &machine_flock, &batch)?;
    if let Some(sink) = push_sink {
        sink.notify_room_updated(&workspace_id.0, machine_flock);
    }
    Ok(true)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn persist_live_rate_limits_update(
    dp: &dyn DataPlaneSyncPort,
    push_sink: Option<&Arc<dyn DataPlanePushSink>>,
    revisions: &ProviderQuotaRevisions,
    workspace_id: &WorkspaceId,
    machine_id: &str,
    config_id: Option<&str>,
    agent_type: &str,
    limits: &[Value],
) {
    if limits.is_empty() {
        return;
    }
    if let Some(cid) = config_id.map(str::trim).filter(|s| !s.is_empty()) {
        let mut g = revisions.lock();
        let entry = g
            .entry((workspace_id.clone(), cid.to_string()))
            .or_insert(0);
        *entry = entry.saturating_add(1);
    }
    if write_rate_limits_if_changed(
        dp,
        push_sink,
        workspace_id,
        machine_id,
        config_id,
        agent_type,
        limits,
    )
    .is_err()
    {
        // Best-effort live quota persistence; never interrupt a running session.
    }
}

const COMMON_ACCOUNT_ENV: &[&str] = &[
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "XDG_CONFIG_HOME",
    "NODE_OPTIONS",
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "DYLD_INSERT_LIBRARIES",
    "DYLD_LIBRARY_PATH",
];

const CLAUDE_ACCOUNT_ENV: &[&str] = &[
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_CUSTOM_HEADERS",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_BEDROCK_BASE_URL",
    "ANTHROPIC_VERTEX_BASE_URL",
    "ANTHROPIC_FOUNDRY_BASE_URL",
    "ANTHROPIC_FOUNDRY_RESOURCE",
    "ANTHROPIC_FOUNDRY_API_KEY",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "CLAUDE_CONFIG_DIR",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
    "CLAUDE_CODE_CUSTOM_OAUTH_URL",
    "CLAUDE_CODE_OAUTH_CLIENT_ID",
    "CLAUDE_CODE_SESSION_ACCESS_TOKEN",
    "CLAUDE_CODE_HOST_AUTH_ENV_VAR",
    "CLAUDE_CODE_HOST_CREDS_FILE",
    "CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR",
    "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
    "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
];

const CODEX_ACCOUNT_ENV: &[&str] = &[
    "CODEX_HOME",
    "CODEX_PATH",
    "CODEX_CONFIG",
    "CODEX_API_KEY",
    "CODEX_ACCESS_TOKEN",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "OPENAI_IDENTITY_TOKEN_FILE",
    "OPENAI_WORKLOAD_IDENTITY_CLIENT_ID",
    "CODEX_REFRESH_TOKEN_URL_OVERRIDE",
    "CODEX_AUTH_CLIENT_ID",
    "LODY_CODEX_API_KEY",
    "LODY_CODEX_PROFILE_CONFIG",
    "MODEL_PROVIDER",
    "DEFAULT_AUTH_REQUEST",
];

const GROK_ACCOUNT_ENV: &[&str] = &[
    "XAI_API_KEY",
    "GROK_PATH",
    "GROK_HOME",
    "GROK_CONFIG",
    "GROK_DEFAULT_MODEL",
    "GROK_WEB_SEARCH_MODEL",
];

const ANTIGRAVITY_NON_ACCOUNT_ENV: &[&str] = &[
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "LANG",
    "LANGUAGE",
    "LC_ALL",
    "LC_COLLATE",
    "LC_CTYPE",
    "LC_MESSAGES",
    "LC_MONETARY",
    "LC_NUMERIC",
    "LC_TIME",
    "TZ",
];

/// Mirrors `isSubscriptionQuotaEligible` in `packages/shared/src/subscription-quota.ts`.
pub(crate) fn is_subscription_quota_eligible(raw: &Value) -> bool {
    let cli_type = raw.get("cliType").and_then(Value::as_str).unwrap_or("");
    if cli_type != "builtin" {
        return true;
    }
    if raw
        .get("brandId")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty())
        || raw
            .get("magpieGatewayUrl")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
        || raw
            .get("codexAuth")
            .and_then(|c| c.get("mode"))
            .and_then(Value::as_str)
            == Some("api-key")
    {
        return false;
    }
    let keys: Vec<String> = raw
        .get("env")
        .and_then(Value::as_object)
        .map(|obj| obj.keys().map(|k| k.to_ascii_uppercase()).collect())
        .unwrap_or_default();
    if keys
        .iter()
        .any(|k| COMMON_ACCOUNT_ENV.contains(&k.as_str()))
    {
        return false;
    }
    let agent_type = raw.get("agentType").and_then(Value::as_str).unwrap_or("");
    match agent_type {
        "claude" => {
            if raw.get("accountProfile").is_some_and(|v| !v.is_null()) {
                return false;
            }
            !keys
                .iter()
                .any(|k| CLAUDE_ACCOUNT_ENV.contains(&k.as_str()))
        }
        "codex" => !keys.iter().any(|k| CODEX_ACCOUNT_ENV.contains(&k.as_str())),
        "grok" => !keys.iter().any(|k| GROK_ACCOUNT_ENV.contains(&k.as_str())),
        "antigravity" => keys
            .iter()
            .all(|k| ANTIGRAVITY_NON_ACCOUNT_ENV.contains(&k.as_str())),
        _ => keys.is_empty(),
    }
}

impl DaemonRuntime {
    pub(crate) fn refresh_provider_rate_limits_impl(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        config_id: &str,
    ) -> PortResult<bool> {
        if matches!(caller, VerifiedPrincipal::AgentSession { .. }) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "agent session principal cannot refresh host provider rate limits",
            ));
        }
        let config_id = config_id.trim();
        if config_id.is_empty() {
            return Ok(false);
        }
        let Some(dp) = &self.data_plane else {
            return Ok(false);
        };
        let Some(raw) = dp.read_agent_config(workspace_id, &self.deps.machine_id.0, config_id)?
        else {
            return Ok(false);
        };
        if !is_subscription_quota_eligible(&raw) {
            return Ok(false);
        }
        let cfg = parse_agent_config_record(config_id, &raw);
        let machine_flock = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", workspace_id.0, self.deps.machine_id.0),
        };
        let cap_queryable = dp
            .flock_get_value(workspace_id, &machine_flock, &["acpCapability", config_id])
            .ok()
            .flatten()
            .and_then(|c| {
                c.get("rateLimits")
                    .and_then(|r| r.get("query"))
                    .and_then(Value::as_bool)
            })
            == Some(true);
        let is_antigravity_quota = (cfg.cli_type == "builtin" && cfg.agent_type == "antigravity")
            || (cfg.cli_type == "registry" && cfg.agent_type == "antigravity-acp");
        if !cap_queryable && !is_antigravity_quota {
            return Ok(false);
        }
        let rev_key = (workspace_id.clone(), config_id.to_string());
        let revision = self
            .provider_quota_updates
            .lock()
            .get(&rev_key)
            .copied()
            .unwrap_or(0);
        let before_fingerprint = serde_json::to_string(&raw).unwrap_or_default();
        let limits = match self.deps.artifacts.query_acp_rate_limits(&cfg) {
            Ok(limits) if !limits.is_empty() => limits,
            Ok(_) | Err(_) => return Ok(false),
        };
        // Re-check that the provider config did not change and no newer live push landed.
        let latest = dp
            .read_agent_config(workspace_id, &self.deps.machine_id.0, config_id)?
            .and_then(|v| serde_json::to_string(&v).ok());
        if latest.as_deref() != Some(before_fingerprint.as_str()) {
            return Ok(false);
        }
        let current_revision = self
            .provider_quota_updates
            .lock()
            .get(&rev_key)
            .copied()
            .unwrap_or(0);
        if current_revision != revision {
            return Ok(false);
        }
        let push_sink = self.push_sink_slot.read().clone();
        let _changed = write_rate_limits_if_changed(
            dp.as_ref(),
            push_sink.as_ref(),
            workspace_id,
            &self.deps.machine_id.0,
            Some(config_id),
            &cfg.agent_type,
            &limits,
        )?;
        if crate::automation_capacity::observe_rate_limits_into_capacity(
            &self.deps,
            workspace_id,
            config_id,
            &limits,
            "query",
            self.deps.clock.now_epoch_ms().as_i64(),
        ) {
            self.wake_workspace_supervisor(workspace_id);
        }
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn eligibility_matches_ts_subscription_quota_rules() {
        assert!(is_subscription_quota_eligible(&json!({
            "cliType": "custom",
            "agentType": "custom",
            "env": { "HOME": "/tmp/custom" }
        })));
        assert!(is_subscription_quota_eligible(&json!({
            "cliType": "builtin",
            "agentType": "claude",
            "env": {}
        })));
        assert!(!is_subscription_quota_eligible(&json!({
            "cliType": "builtin",
            "agentType": "claude",
            "env": { "ANTHROPIC_API_KEY": "sk-test" }
        })));
        assert!(!is_subscription_quota_eligible(&json!({
            "cliType": "builtin",
            "agentType": "codex",
            "codexAuth": { "mode": "api-key" }
        })));
        assert!(is_subscription_quota_eligible(&json!({
            "cliType": "builtin",
            "agentType": "antigravity",
            "env": { "HTTPS_PROXY": "http://127.0.0.1:8080" }
        })));
        assert!(!is_subscription_quota_eligible(&json!({
            "cliType": "builtin",
            "agentType": "antigravity",
            "env": { "CUSTOM_TOKEN": "secret" }
        })));
    }

    #[test]
    fn refresh_writes_flock_preserves_cache_on_error_and_does_not_block_other_providers() {
        use crate::{DaemonDependencies, SystemClock, SystemIdGenerator, test_support};
        use lody_ports::{
            AgentConfigRecord, ArtifactRegistryPort, DataPlaneDelta, DataPlaneRoom,
            DataPlaneSyncPort, DataPlaneSyncResult, EnginePort, EpochKeyMaterial,
            InstalledArtifact, MachineId, ManagedArtifactSource, PortError, PortErrorKind,
            QueuedDraftItem, SessionId, StaticMachineIdentity, StorageLeaseMode,
            UnavailableAutomationSandbox, UnavailableAutomationStore,
            UnavailableGithubPollerClient, UnavailablePrPollerStore, UnavailablePtyPort,
            UnavailableScheduleLedger, UnavailableScheduleRepo, UserId, WorkspaceSecurityMode,
        };
        use parking_lot::Mutex;
        use std::collections::BTreeMap;
        use std::path::{Path, PathBuf};
        use std::sync::{Arc, mpsc};

        struct FakeDataPlane {
            configs: Mutex<BTreeMap<String, Value>>,
            flock: Mutex<BTreeMap<Vec<String>, Value>>,
            put_batch_calls: Mutex<usize>,
        }
        impl DataPlaneSyncPort for FakeDataPlane {
            fn export_room_delta(
                &self,
                _: &WorkspaceId,
                _: &DataPlaneRoom,
                _: Option<&str>,
            ) -> PortResult<DataPlaneSyncResult> {
                Err(PortError::new(PortErrorKind::Unavailable, "unused"))
            }
            fn import_room_delta(
                &self,
                _: &WorkspaceId,
                _: &DataPlaneRoom,
                _: DataPlaneDelta,
            ) -> PortResult<Option<String>> {
                Err(PortError::new(PortErrorKind::Unavailable, "unused"))
            }
            fn read_agent_config(
                &self,
                _: &WorkspaceId,
                _: &str,
                config_id: &str,
            ) -> PortResult<Option<Value>> {
                Ok(self.configs.lock().get(config_id).cloned())
            }
            fn flock_get_value(
                &self,
                _: &WorkspaceId,
                _: &DataPlaneRoom,
                key: &[&str],
            ) -> PortResult<Option<Value>> {
                let k: Vec<String> = key.iter().map(|s| (*s).to_string()).collect();
                Ok(self.flock.lock().get(&k).cloned())
            }
            fn flock_put_batch(
                &self,
                _: &WorkspaceId,
                _: &DataPlaneRoom,
                entries: &[(&[&str], &Value)],
            ) -> PortResult<()> {
                *self.put_batch_calls.lock() += 1;
                let mut g = self.flock.lock();
                for (k, v) in entries {
                    let owned: Vec<String> = k.iter().map(|s| (*s).to_string()).collect();
                    g.insert(owned, (*v).clone());
                }
                Ok(())
            }
        }

        struct FakeArtifacts {
            source: ManagedArtifactSource,
            fail_fast: Mutex<bool>,
            slow_entered: Mutex<Option<mpsc::Sender<()>>>,
            slow_release: Mutex<Option<mpsc::Receiver<()>>>,
        }
        impl ArtifactRegistryPort for FakeArtifacts {
            fn source(&self) -> &ManagedArtifactSource {
                &self.source
            }
            fn resolve_acp_launch_spec(
                &self,
                cfg: &AgentConfigRecord,
                cwd: &Path,
                _: Vec<lody_ports::McpServerMount>,
            ) -> PortResult<lody_ports::AcpSpawnSpec> {
                Ok(lody_ports::AcpSpawnSpec {
                    adapter_id: cfg.agent_type.clone(),
                    command: PathBuf::from("true"),
                    args: Vec::new(),
                    env: BTreeMap::new(),
                    cwd: cwd.to_path_buf(),
                    mcp_mounts: Vec::new(),
                    resume_session_id: None,
                    session_config: None,
                })
            }
            fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
                Err(PortError::new(PortErrorKind::Unavailable, "unused"))
            }
            fn query_acp_rate_limits(&self, cfg: &AgentConfigRecord) -> PortResult<Vec<Value>> {
                if cfg.id == "cfg-slow" {
                    if let Some(tx) = self.slow_entered.lock().take() {
                        let _sent = tx.send(());
                    }
                    if let Some(rx) = self.slow_release.lock().take() {
                        let _released = rx.recv_timeout(std::time::Duration::from_secs(5));
                    }
                    return Ok(vec![json!({
                        "limitId": "primary",
                        "scope": { "providerId": "custom" },
                        "windows": [{ "usedPercent": 11, "windowDurationSeconds": 18000, "resetsAtEpochSeconds": 1800000000 }]
                    })]);
                }
                if *self.fail_fast.lock() {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "temporary error",
                    ));
                }
                Ok(vec![json!({
                    "limitId": "primary",
                    "scope": { "providerId": "custom" },
                    "windows": [{ "usedPercent": 42, "windowDurationSeconds": 18000, "resetsAtEpochSeconds": 1800000000 }]
                })])
            }
        }

        struct StubEngine;
        impl EnginePort for StubEngine {
            fn is_connected(&self) -> bool {
                true
            }
            fn read_workspace_security_mode(
                &self,
                _: &WorkspaceId,
            ) -> PortResult<WorkspaceSecurityMode> {
                Ok(WorkspaceSecurityMode::Plaintext)
            }
            fn read_session_meta(
                &self,
                _: &WorkspaceId,
                _: &lody_ports::SessionId,
            ) -> PortResult<Option<lody_ports::SessionMetaSnapshot>> {
                Ok(None)
            }
            fn list_session_metas(
                &self,
                _: &WorkspaceId,
            ) -> PortResult<Vec<lody_ports::SessionMetaSnapshot>> {
                Ok(Vec::new())
            }
            fn upsert_session_meta(&self, _: &lody_ports::SessionMetaSnapshot) -> PortResult<()> {
                Ok(())
            }
            fn promote_next_queued_draft(
                &self,
                _: &WorkspaceId,
                _: &SessionId,
            ) -> PortResult<Option<QueuedDraftItem>> {
                Ok(None)
            }
            fn set_message_queue_paused(
                &self,
                _: &WorkspaceId,
                _: &SessionId,
                _: bool,
            ) -> PortResult<()> {
                Ok(())
            }
            fn install_workspace_epoch_keys(
                &self,
                _: &WorkspaceId,
                _: &[EpochKeyMaterial],
            ) -> PortResult<()> {
                Ok(())
            }
        }

        let dp = Arc::new(FakeDataPlane {
            configs: Mutex::new(BTreeMap::from([
                (
                    "cfg-fast".to_string(),
                    json!({ "id": "cfg-fast", "cliType": "custom", "agentType": "custom", "command": "/bin/true" }),
                ),
                (
                    "cfg-slow".to_string(),
                    json!({ "id": "cfg-slow", "cliType": "custom", "agentType": "custom", "command": "/bin/true" }),
                ),
            ])),
            flock: Mutex::new(BTreeMap::from([
                (
                    vec!["acpCapability".to_string(), "cfg-fast".to_string()],
                    json!({ "rateLimits": { "version": 1, "query": true } }),
                ),
                (
                    vec!["acpCapability".to_string(), "cfg-slow".to_string()],
                    json!({ "rateLimits": { "version": 1, "query": true } }),
                ),
            ])),
            put_batch_calls: Mutex::new(0),
        });
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let artifacts = Arc::new(FakeArtifacts {
            source: ManagedArtifactSource::Disabled,
            fail_fast: Mutex::new(false),
            slow_entered: Mutex::new(Some(entered_tx)),
            slow_release: Mutex::new(Some(release_rx)),
        });
        let rt = Arc::new(
            DaemonRuntime::new(DaemonDependencies {
                machine_id: MachineId("m-rl".to_string()),
                identity: Arc::new(StaticMachineIdentity(MachineId("m-rl".to_string()))),
                default_cwd: std::env::temp_dir(),
                shell_command: ("sh".to_string(), vec![]),
                agent_env_builder: Arc::new(|_| BTreeMap::new()),
                terminal_env_builder: Arc::new(|_| BTreeMap::new()),
                storage_lease_mode: StorageLeaseMode::OnlineHost,
                engine: Arc::new(StubEngine),
                history: Arc::new(test_support::NoopHistory),
                inbox: Arc::new(test_support::NoopInbox),
                projects: Arc::new(test_support::NoopProjects),
                schedule_repo: Arc::new(UnavailableScheduleRepo),
                schedule_ledger: Arc::new(UnavailableScheduleLedger),
                automation_store: Arc::new(UnavailableAutomationStore),
                automation_sandbox: Arc::new(UnavailableAutomationSandbox),
                pr_poller_store: Arc::new(UnavailablePrPollerStore),
                github_poller: Arc::new(UnavailableGithubPollerClient),
                diff_store: Arc::new(test_support::NoopDiff),
                artifacts: Arc::clone(&artifacts) as Arc<dyn ArtifactRegistryPort>,
                acp: Arc::new(test_support::NoopAcp),
                pty: Arc::new(UnavailablePtyPort),
                worktree: Arc::new(test_support::NoopWorktree),
                backend: None,
                clock: Arc::new(SystemClock::new()),
                ids: Arc::new(SystemIdGenerator::new()),
                storage_lease: None,
            })
            .with_data_plane(Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>),
        );

        let caller = VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: Some(UserId("u-1".to_string())),
        };
        let ws = WorkspaceId("ws-rl".to_string());

        // Start a blocked slow provider on another thread and confirm fast provider finishes immediately.
        let rt_slow = Arc::clone(&rt);
        let caller_slow = caller.clone();
        let ws_slow = ws.clone();
        let slow_thread = std::thread::spawn(move || {
            rt_slow
                .refresh_provider_rate_limits_impl(&caller_slow, &ws_slow, "cfg-slow")
                .expect("slow refresh returns Ok(false)")
        });
        entered_rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("slow provider entered");

        let ok = rt
            .refresh_provider_rate_limits_impl(&caller, &ws, "cfg-fast")
            .expect("fast refresh must not block on slow provider");
        assert!(ok);
        let stored_key = vec![
            "rateLimit".to_string(),
            "cfg-fast".to_string(),
            "custom".to_string(),
            "primary".to_string(),
        ];
        let stored = dp
            .flock
            .lock()
            .get(&stored_key)
            .cloned()
            .expect("rateLimit written to machine flock");
        assert_eq!(stored["windows"][0]["usedPercent"], 42);
        assert_eq!(*dp.put_batch_calls.lock(), 1);

        // Repeating the identical quota must NOT write redundant rows into synced state.
        assert!(
            rt.refresh_provider_rate_limits_impl(&caller, &ws, "cfg-fast")
                .expect("unchanged refresh succeeds")
        );
        assert_eq!(*dp.put_batch_calls.lock(), 1);

        // A live push arriving while cfg-slow's manual query is in flight must NOT be overwritten.
        let pushed_slow = json!({
            "limitId": "primary",
            "scope": { "providerId": "custom" },
            "windows": [{ "usedPercent": 88, "windowDurationSeconds": 18000, "resetsAtEpochSeconds": 1800000000 }]
        });
        persist_live_rate_limits_update(
            dp.as_ref(),
            None,
            &rt.provider_quota_updates,
            &ws,
            "m-rl",
            Some("cfg-slow"),
            "custom",
            std::slice::from_ref(&pushed_slow),
        );
        let slow_key = vec![
            "rateLimit".to_string(),
            "cfg-slow".to_string(),
            "custom".to_string(),
            "primary".to_string(),
        ];
        assert_eq!(
            dp.flock.lock().get(&slow_key).expect("pushed slow")["windows"][0]["usedPercent"],
            88
        );

        // Failing refresh preserves previously cached quota.
        *artifacts.fail_fast.lock() = true;
        let failed = rt
            .refresh_provider_rate_limits_impl(&caller, &ws, "cfg-fast")
            .expect("failing refresh returns Ok(false)");
        assert!(!failed);
        assert_eq!(
            dp.flock.lock().get(&stored_key).expect("cached preserved")["windows"][0]["usedPercent"],
            42
        );

        // Release cfg-slow's stale manual query (which returns 11%) -> must NOT overwrite 88%.
        let _released = release_tx.send(());
        assert!(!slow_thread.join().expect("slow join"));
        assert_eq!(
            dp.flock.lock().get(&slow_key).expect("live push preserved")["windows"][0]["usedPercent"],
            88
        );
    }
}
