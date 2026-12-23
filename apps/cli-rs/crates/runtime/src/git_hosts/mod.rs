pub mod discovery;
pub mod git_transport;
pub mod protocol;
pub mod store;
pub mod transport;
pub mod types;

#[cfg(test)]
mod tests;

use discovery::discover_gitlab_host_candidates;
use futures_util::stream::{self, StreamExt};
use lody_ports::ClockPort;
use parking_lot::Mutex;
use protocol::GitLabConnectionTestResult;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use store::{GitHostStore, StoredGitHostEntry};
use transport::GitLabTransport;
use types::{
    DiscoveredGitHostCandidate, GitHostConnectionStatus, GitHostConnectionTestResult, GitHostKind,
    GitHostUpsertInput, GitLabInstanceConfig, LocalProjectDiscoveryHint, MachineGitHostSummary,
    derive_git_host_instance_id, normalize_git_host_base_url, normalize_user_git_host_url,
};

#[derive(Debug, Clone)]
struct CachedProbe {
    result: GitLabConnectionTestResult,
    checked_at_ms: u64,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case", deny_unknown_fields)]
enum ControlOpV1 {
    #[serde(rename_all = "camelCase")]
    List {
        #[serde(default)]
        probe: Option<bool>,
        #[serde(default)]
        force_refresh: Option<bool>,
    },
    #[serde(rename_all = "camelCase")]
    Discover {
        #[serde(default)]
        probe: Option<bool>,
    },
    #[serde(rename_all = "camelCase")]
    Upsert { input: GitHostUpsertInput },
    #[serde(rename_all = "camelCase")]
    Remove { instance_id: String },
    #[serde(rename_all = "camelCase")]
    Test {
        #[serde(default)]
        instance_id: Option<String>,
        #[serde(default)]
        input: Option<GitHostUpsertInput>,
    },
}

pub struct GitHostService {
    store: GitHostStore,
    transport: GitLabTransport,
    clock: Arc<dyn ClockPort>,
    probes: Mutex<HashMap<String, CachedProbe>>,
}

impl GitHostService {
    pub fn new(data_dir: PathBuf, clock: Arc<dyn ClockPort>) -> Self {
        Self {
            store: GitHostStore::new(data_dir, Arc::clone(&clock)),
            transport: GitLabTransport::new(),
            clock,
            probes: Mutex::new(HashMap::new()),
        }
    }

    #[cfg(test)]
    pub fn with_store(store: GitHostStore, clock: Arc<dyn ClockPort>) -> Self {
        Self {
            store,
            transport: GitLabTransport::new(),
            clock,
            probes: Mutex::new(HashMap::new()),
        }
    }

    fn to_summary(&self, entry: StoredGitHostEntry) -> MachineGitHostSummary {
        let probe = self.probes.lock().get(&entry.config.id).cloned();
        let (status, account, server_version, graphql_supported, last_error, checked_at_ms) =
            match probe {
                None => (
                    GitHostConnectionStatus::Unconfigured,
                    None,
                    None,
                    None,
                    None,
                    None,
                ),
                Some(CachedProbe {
                    result:
                        GitLabConnectionTestResult::Connected {
                            account,
                            server_version,
                            graphql_supported,
                            ..
                        },
                    checked_at_ms,
                }) => (
                    GitHostConnectionStatus::Connected,
                    Some(account),
                    server_version,
                    Some(graphql_supported),
                    None,
                    Some(checked_at_ms),
                ),
                Some(CachedProbe {
                    result:
                        GitLabConnectionTestResult::Unauthenticated {
                            server_version,
                            error,
                            ..
                        },
                    checked_at_ms,
                }) => (
                    GitHostConnectionStatus::Unauthenticated,
                    None,
                    server_version,
                    None,
                    Some(error),
                    Some(checked_at_ms),
                ),
                Some(CachedProbe {
                    result:
                        GitLabConnectionTestResult::Unreachable {
                            server_version,
                            error,
                            ..
                        },
                    checked_at_ms,
                }) => (
                    GitHostConnectionStatus::Unreachable,
                    None,
                    server_version,
                    None,
                    Some(error),
                    Some(checked_at_ms),
                ),
            };
        MachineGitHostSummary {
            id: entry.config.id,
            kind: entry.config.kind,
            display_name: entry.config.display_name,
            base_url: entry.config.base_url,
            ssh_hosts: entry.config.ssh_hosts,
            auth_mode: entry.config.auth_mode,
            env_var: entry.config.env_var,
            tls: entry.config.tls,
            source: entry.source,
            has_token: entry.has_token,
            status,
            account,
            server_version,
            graphql_supported,
            last_error,
            checked_at_ms,
        }
    }

    pub async fn list_summaries(
        &self,
        probe: bool,
        force_refresh_discovery: bool,
    ) -> Vec<MachineGitHostSummary> {
        let entries = self.store.list_entries(force_refresh_discovery);
        if probe {
            let configs: Vec<GitLabInstanceConfig> =
                entries.iter().map(|e| e.config.clone()).collect();
            stream::iter(configs)
                .map(|cfg| async move {
                    drop(self.probe_instance(&cfg, None).await);
                })
                .buffer_unordered(4)
                .collect::<Vec<()>>()
                .await;
        }
        entries.into_iter().map(|e| self.to_summary(e)).collect()
    }

    pub async fn probe_instance(
        &self,
        instance: &GitLabInstanceConfig,
        override_token: Option<&str>,
    ) -> GitLabConnectionTestResult {
        let resolved_token = match override_token
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
        {
            Some(tok) => Some(tok),
            None => self.store.resolve_raw_token(instance).await,
        };
        let result = self
            .transport
            .test_connection(instance, resolved_token.as_deref(), None)
            .await;
        let checked_at_ms = self.clock.now_epoch_ms().as_u64();
        self.probes.lock().insert(
            instance.id.clone(),
            CachedProbe {
                result: result.clone(),
                checked_at_ms,
            },
        );
        result
    }

    pub async fn probe_stored_instance(
        &self,
        id_or_url: &str,
    ) -> Option<GitLabConnectionTestResult> {
        let entry = self.store.find_by_id(id_or_url).or_else(|| {
            let url = normalize_user_git_host_url(id_or_url)?;
            self.store.find_by_base_url(GitHostKind::Gitlab, &url)
        })?;
        Some(self.probe_instance(&entry.config, None).await)
    }

    pub async fn test_connection_input(
        &self,
        input: &GitHostUpsertInput,
    ) -> GitLabConnectionTestResult {
        let Some(base_url) = normalize_git_host_base_url(&input.base_url) else {
            return GitLabConnectionTestResult::Unreachable {
                reason: protocol::GitLabUnreachableReason::NetworkOrHttp,
                server_version: None,
                error: format!("Invalid Git host URL: {}", input.base_url),
            };
        };
        let kind = input.kind.unwrap_or(GitHostKind::Gitlab);
        let Some(id) = derive_git_host_instance_id(kind, &base_url) else {
            return GitLabConnectionTestResult::Unreachable {
                reason: protocol::GitLabUnreachableReason::NetworkOrHttp,
                server_version: None,
                error: format!("Invalid Git host URL: {}", input.base_url),
            };
        };
        let previous = self.store.find_by_id(&id).map(|e| e.config);
        let candidate = match self.store.build_candidate_config(input, previous.as_ref()) {
            Ok(cfg) => cfg,
            Err(err) => {
                return GitLabConnectionTestResult::Unreachable {
                    reason: protocol::GitLabUnreachableReason::NetworkOrHttp,
                    server_version: None,
                    error: err,
                };
            }
        };
        let token: Option<String> = match &input.token {
            Some(explicit) => explicit
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned),
            None => match self.store.get_stored_token(&id) {
                Some(stored) => Some(stored),
                None => self.store.resolve_raw_token(&candidate).await,
            },
        };
        self.transport
            .test_connection(&candidate, token.as_deref(), None)
            .await
    }

    pub async fn upsert_instance(
        &self,
        input: &GitHostUpsertInput,
    ) -> Result<MachineGitHostSummary, String> {
        let entry = self.store.upsert_instance(input)?;
        self.transport.clear_instance_state(&entry.config.id);
        self.probes.lock().remove(&entry.config.id);
        drop(self.probe_instance(&entry.config, None).await);
        Ok(self.to_summary(entry))
    }

    pub fn remove_instance(&self, instance_id: &str) -> Result<bool, String> {
        let removed = self.store.remove_instance(instance_id)?;
        self.transport.clear_instance_state(instance_id);
        self.probes.lock().remove(instance_id);
        Ok(removed)
    }

    pub async fn discover_hosts(
        &self,
        local_projects: &[LocalProjectDiscoveryHint],
        probe: bool,
    ) -> Vec<DiscoveredGitHostCandidate> {
        discover_gitlab_host_candidates(&self.store, &self.transport, local_projects, probe).await
    }

    pub async fn execute_control_operation(
        &self,
        params: Value,
        local_projects: &[LocalProjectDiscoveryHint],
    ) -> Value {
        let op: ControlOpV1 = match serde_json::from_value(params) {
            Ok(parsed) => parsed,
            Err(err) => {
                return error_result(format!("Invalid machine/git-host-control params: {err}"));
            }
        };
        match op {
            ControlOpV1::List {
                probe,
                force_refresh,
            } => {
                let hosts = self
                    .list_summaries(probe == Some(true), force_refresh == Some(true))
                    .await;
                json!({
                    "type": "machine/git-host-control",
                    "ok": true,
                    "hosts": hosts,
                })
            }
            ControlOpV1::Discover { probe } => {
                let (discovered, hosts) = tokio::join!(
                    self.discover_hosts(local_projects, probe != Some(false)),
                    self.list_summaries(false, false),
                );
                json!({
                    "type": "machine/git-host-control",
                    "ok": true,
                    "discovered": discovered,
                    "hosts": hosts,
                })
            }
            ControlOpV1::Upsert { mut input } => {
                let Some(normalized) = normalize_user_git_host_url(&input.base_url) else {
                    return error_result(format!("Invalid Git host URL: {}", input.base_url));
                };
                input.base_url = normalized;
                match self.upsert_instance(&input).await {
                    Ok(host) => {
                        let hosts = self.list_summaries(false, false).await;
                        json!({
                            "type": "machine/git-host-control",
                            "ok": true,
                            "host": host,
                            "hosts": hosts,
                        })
                    }
                    Err(err) => error_result(err),
                }
            }
            ControlOpV1::Remove { instance_id } => {
                let trimmed = instance_id.trim();
                if trimmed.is_empty() {
                    return error_result("Missing instanceId".to_owned());
                }
                match self.remove_instance(trimmed) {
                    Ok(removed) => {
                        let hosts = self.list_summaries(false, false).await;
                        json!({
                            "type": "machine/git-host-control",
                            "ok": true,
                            "removed": removed,
                            "hosts": hosts,
                        })
                    }
                    Err(err) => error_result(err),
                }
            }
            ControlOpV1::Test { instance_id, input } => match (instance_id, input) {
                (None, Some(mut raw_input)) => {
                    let Some(normalized) = normalize_user_git_host_url(&raw_input.base_url) else {
                        return error_result(format!(
                            "Invalid Git host URL: {}",
                            raw_input.base_url
                        ));
                    };
                    raw_input.base_url = normalized;
                    let result = self.test_connection_input(&raw_input).await;
                    json!({
                        "type": "machine/git-host-control",
                        "ok": true,
                        "testResult": to_rpc_test_result(&result),
                    })
                }
                (Some(id), None) => {
                    let trimmed = id.trim();
                    if trimmed.is_empty() {
                        return error_result("Missing instanceId".to_owned());
                    }
                    let Some(result) = self.probe_stored_instance(trimmed).await else {
                        return error_result(format!("Git host instance not found: {trimmed}"));
                    };
                    let hosts = self.list_summaries(false, false).await;
                    json!({
                        "type": "machine/git-host-control",
                        "ok": true,
                        "testResult": to_rpc_test_result(&result),
                        "hosts": hosts,
                    })
                }
                _ => error_result(
                    "Invalid test operation: provide either instanceId or input".to_owned(),
                ),
            },
        }
    }
}

fn error_result(error: String) -> Value {
    json!({
        "type": "machine/git-host-control",
        "ok": false,
        "error": error,
    })
}

fn to_rpc_test_result(result: &GitLabConnectionTestResult) -> GitHostConnectionTestResult {
    match result {
        GitLabConnectionTestResult::Connected {
            account,
            server_version,
            graphql_supported,
            ..
        } => GitHostConnectionTestResult {
            ok: true,
            status: GitHostConnectionStatus::Connected,
            account: Some(account.clone()),
            server_version: server_version.clone(),
            graphql_supported: Some(*graphql_supported),
            error: None,
        },
        GitLabConnectionTestResult::Unauthenticated {
            server_version,
            error,
            ..
        } => GitHostConnectionTestResult {
            ok: false,
            status: GitHostConnectionStatus::Unauthenticated,
            account: None,
            server_version: server_version.clone(),
            graphql_supported: None,
            error: Some(error.clone()),
        },
        GitLabConnectionTestResult::Unreachable {
            server_version,
            error,
            ..
        } => GitHostConnectionTestResult {
            ok: false,
            status: GitHostConnectionStatus::Unreachable,
            account: None,
            server_version: server_version.clone(),
            graphql_supported: None,
            error: Some(error.clone()),
        },
    }
}
